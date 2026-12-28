import { organization, requestLog, requestMinute } from "@wcws/db";
import { dnsLabel, revisionTag, routerName, scopeName } from "@wcws/runtime";
import { type AccessRecord, newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	connectOk,
	enrollAgent,
	freePort,
	type Identity,
	waitUntil,
} from "../../../test/agent-client";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { type RunningGateway, startGateway } from "../gateway";
import { pruneRequests, RequestIngestor } from "./ingest";
import {
	LATENCY_BOUNDS_MS,
	LATENCY_BUCKETS,
	latencyBucket,
	quantileFromHistogram,
} from "./latency";
import { attribute, buildRouteIndex } from "./routes";
import { escapeLike } from "./service";

const MINUTE = 60_000;

const record = (over: Partial<AccessRecord> = {}): AccessRecord => ({
	ts: Date.now(),
	router: "",
	service: "",
	host: "shop.example.com",
	method: "GET",
	path: "/",
	status: 200,
	durationMs: 12,
	bytes: 100,
	clientIp: "203.0.113.0",
	...over,
});

describe("latency histogram", () => {
	it("puts a duration into the first bucket whose bound it does not exceed", () => {
		expect(latencyBucket(0.5)).toBe(0);
		expect(latencyBucket(1)).toBe(0);
		expect(latencyBucket(1.01)).toBe(1);
		expect(latencyBucket(1000)).toBe(LATENCY_BOUNDS_MS.indexOf(1000));
		expect(latencyBucket(10 ** 9)).toBe(LATENCY_BUCKETS - 1);
	});

	it("reads percentiles from added histograms and returns null for none", () => {
		const hist = new Array<number>(LATENCY_BUCKETS).fill(0);
		hist[latencyBucket(8)] = 90;
		hist[latencyBucket(900)] = 10;
		expect(quantileFromHistogram(hist, 0.5)).toBeLessThanOrEqual(10);
		expect(quantileFromHistogram(hist, 0.95)).toBeGreaterThan(500);
		expect(quantileFromHistogram(hist, 0.95)).toBeLessThanOrEqual(1000);
		expect(quantileFromHistogram(new Array<number>(LATENCY_BUCKETS).fill(0), 0.5)).toBeNull();
	});
});

describe("router to service mapping", () => {
	const mk = (id: string, name: string, org = "acme") => ({
		id,
		name,
		orgSlug: org,
		projectSlug: "shop",
		environmentSlug: "prod",
		domains: [{ host: "Shop.Example.com", port: 80, path: "/", https: false }],
	});

	it("matches the Docker router, redirect router and backend names of a service", () => {
		const ref = { orgSlug: "acme", projectSlug: "shop", environmentSlug: "prod", name: "web" };
		const index = buildRouteIndex([mk("svc_web", "web")]);
		const names = [
			routerName({ ...ref, workloadId: "svc_web" }, 0),
			`${routerName({ ...ref, workloadId: "svc_web" }, 0)}-tls`,
			`${dnsLabel(`${scopeName(ref)}-web`, 128)}-8080`,
			`${dnsLabel(`${scopeName(ref)}-web`, 128)}-redir-0-tls`,
		];
		for (const name of names) {
			expect(
				attribute(index, record({ router: name, host: "other.example.com" })).serviceId,
				name,
			).toBe("svc_web");
		}
	});

	it("prefers the longest prefix so a service named web does not swallow web-api", () => {
		const index = buildRouteIndex([mk("svc_web", "web"), mk("svc_api", "web-api")]);
		const apiRouter = `${dnsLabel(`${scopeName({ orgSlug: "acme", projectSlug: "shop", environmentSlug: "prod" })}-web-api`, 128)}-0`;
		expect(attribute(index, record({ router: apiRouter })).serviceId).toBe("svc_api");
	});

	it("never matches a name from another organization, project or environment", () => {
		const index = buildRouteIndex([mk("svc_web", "web")]);
		const foreign = routerName(
			{
				orgSlug: "rival",
				projectSlug: "shop",
				environmentSlug: "prod",
				name: "web",
				workloadId: "x",
			},
			0,
		);
		expect(
			attribute(index, record({ router: foreign, host: "unrelated.example.org" })).serviceId,
		).toBeNull();
	});

	it("falls back to the domain when the names say nothing, longest path first, and ignores other hosts", () => {
		const index = buildRouteIndex([
			{
				...mk("svc_root", "web"),
				domains: [{ host: "shop.example.com", port: 80, path: "/", https: false }],
			},
			{
				...mk("svc_blog", "blog"),
				domains: [{ host: "shop.example.com", port: 80, path: "/blog", https: false }],
			},
		]);
		expect(attribute(index, record({ path: "/blog/post-1" })).serviceId).toBe("svc_blog");
		expect(attribute(index, record({ path: "/blogger" })).serviceId).toBe("svc_root");
		expect(attribute(index, record({ host: "elsewhere.example.com" })).serviceId).toBeNull();
	});

	describe("canary legs", () => {
		const scope = scopeName({ orgSlug: "acme", projectSlug: "shop", environmentSlug: "prod" });
		const prefix = `${dnsLabel(`${scope}-web`, 128)}-`;
		const router = routerName(
			{
				orgSlug: "acme",
				projectSlug: "shop",
				environmentSlug: "prod",
				name: "web",
				workloadId: "svc_web",
			},
			0,
		);
		const index = buildRouteIndex([mk("svc_web", "web")]);
		const tag = revisionTag("rev_new");

		it("reads the canary leg and its revision from the Docker backend the proxy logged", () => {
			const hit = attribute(index, record({ router, service: `${prefix}8080-canary-${tag}` }));
			expect(hit).toEqual({ serviceId: "svc_web", variant: "canary", revision: tag });
		});

		it("reads the stable leg of a Docker canary", () => {
			const stable = revisionTag("rev_old");
			const hit = attribute(index, record({ router, service: `${prefix}8080-stable-${stable}` }));
			expect(hit).toEqual({ serviceId: "svc_web", variant: "stable", revision: stable });
		});

		it("reads the canary Service of a Kubernetes canary", () => {
			const hit = attribute(index, record({ router, service: `${prefix}canary-${tag}-8080` }));
			expect(hit).toEqual({ serviceId: "svc_web", variant: "canary", revision: tag });
		});

		it("has no variant for ordinary traffic, the weighted parent or a redirect", () => {
			for (const service of [`${prefix}8080`, `${prefix}redir-0`, ""]) {
				const hit = attribute(index, record({ router, service }));
				expect(hit, service).toEqual({ serviceId: "svc_web", variant: null, revision: null });
			}
		});

		it("never reads a leg for a service of another organization", () => {
			const foreign = `${dnsLabel(`${scopeName({ orgSlug: "rival", projectSlug: "shop", environmentSlug: "prod" })}-web`, 128)}-`;
			const hit = attribute(
				index,
				record({ service: `${foreign}8080-canary-${tag}`, host: "unrelated.example.org" }),
			);
			expect(hit).toEqual({ serviceId: null, variant: null, revision: null });
		});

		it("does not let a backend of one service mark the traffic of another as a canary", () => {
			const two = buildRouteIndex([mk("svc_web", "web"), mk("svc_api", "api")]);
			const apiPrefix = `${dnsLabel(`${scope}-api`, 128)}-`;
			const hit = attribute(two, record({ router, service: `${apiPrefix}8080-canary-${tag}` }));
			// The router says web; the backend belongs to api, so it is no leg of web.
			expect(hit).toEqual({ serviceId: "svc_web", variant: null, revision: null });
		});
	});

	it("escapes ILIKE wildcards in a path filter", () => {
		expect(escapeLike("100%_done\\")).toBe("100\\%\\_done\\\\");
	});
});

describe("requests ingest, queries and isolation", () => {
	let h: Harness;
	let ownerA: Actor;
	let ownerB: Actor;
	let developerA: Actor;
	let viewerA: Actor;
	let orgA: string;
	let orgB: string;
	let nodeA: string;
	let nodeA2: string;
	let nodeB: string;
	let webA: string;
	let apiA: string;
	let farA: string;
	let webB: string;
	let refs: Record<
		string,
		{ orgSlug: string; projectSlug: string; environmentSlug: string; name: string }
	>;
	let now = Date.now();

	const routerOf = (key: string, index = 0): string =>
		routerName({ ...(refs[key] as (typeof refs)[string]), workloadId: key }, index);
	const ingest = (opts: ConstructorParameters<typeof RequestIngestor>[1] = {}) =>
		new RequestIngestor(h.deps.db, { now: () => now, routeTtlMs: 0, ...opts });

	async function placeService(
		owner: Actor,
		org: string,
		nodeId: string,
		name: string,
		host: string,
	): Promise<string> {
		const project = await owner.caller.project.create({ name: `Shop ${name}` });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		const svc = await owner.caller.service.create({
			environmentId: env.id,
			name,
			spec: sampleSpec(nodeId, { domains: [{ host, port: 80, path: "/", https: false }] }),
		});
		const [orgRow] = await h.db.db.select().from(organization).where(eq(organization.id, org));
		refs[svc.id] = {
			orgSlug: orgRow?.slug ?? "",
			projectSlug: project.slug,
			environmentSlug: env.slug,
			name,
		};
		return svc.id;
	}

	beforeAll(async () => {
		h = await createHarness();
		refs = {};
		orgA = await h.createOrg("Alpha");
		orgB = await h.createOrg("Beta");
		ownerA = await h.addUser(orgA, "owner");
		developerA = await h.addUser(orgA, "developer");
		viewerA = await h.addUser(orgA, "viewer");
		ownerB = await h.addUser(orgB, "owner");
		nodeA = await h.addNode(orgA, "a1");
		nodeA2 = await h.addNode(orgA, "a2");
		nodeB = await h.addNode(orgB, "b1");
		webA = await placeService(ownerA, orgA, nodeA, "web", "shop.alpha.example.com");
		apiA = await placeService(ownerA, orgA, nodeA, "api", "api.alpha.example.com");
		farA = await placeService(ownerA, orgA, nodeA2, "far", "far.alpha.example.com");
		webB = await placeService(ownerB, orgB, nodeB, "web", "shop.beta.example.com");
	});
	afterAll(async () => {
		await h.close();
	});

	it("attributes records to services of the sender's node and organization only", async () => {
		const ing = ingest();
		now = Date.now();
		ing.record({ id: nodeA, organizationId: orgA }, [
			record({ ts: now, router: routerOf(webA), host: "shop.alpha.example.com", path: "/a" }),
			record({ ts: now, router: routerOf(apiA), host: "api.alpha.example.com", path: "/b" }),
			// A node cannot claim a service of another organization...
			record({
				ts: now,
				router: routerOf(webB),
				host: "unrelated.example.org",
				path: "/stolen-org",
			}),
			// ...nor one of its own organization that runs on a different node.
			record({
				ts: now,
				router: routerOf(farA),
				host: "unrelated.example.org",
				path: "/stolen-node",
			}),
			record({
				ts: now,
				router: "",
				host: "probe.example.org",
				path: "/wp-login.php",
				status: 404,
			}),
		]);
		await ing.flush();
		const rows = await h.db.db.select().from(requestLog).where(eq(requestLog.organizationId, orgA));
		const byPath = Object.fromEntries(rows.map((r) => [r.path, r.serviceId]));
		expect(byPath["/a"]).toBe(webA);
		expect(byPath["/b"]).toBe(apiA);
		expect(byPath["/stolen-org"]).toBeNull();
		expect(byPath["/stolen-node"]).toBeNull();
		expect(byPath["/wp-login.php"]).toBeNull();
		// Everything the node sent stays inside its own organization.
		expect(rows.every((r) => r.organizationId === orgA && r.nodeId === nodeA)).toBe(true);
		expect(
			await h.db.db.select().from(requestLog).where(eq(requestLog.organizationId, orgB)),
		).toHaveLength(0);
		const minutes = await h.db.db.select().from(requestMinute);
		expect(minutes.every((m) => m.organizationId === orgA)).toBe(true);
		expect(minutes.map((m) => m.serviceId).sort()).toEqual([apiA, webA].sort());
	});

	it("stores no query string, header or full address, only the schema columns", async () => {
		const columns = Object.keys(requestLog)
			.filter((k) => k !== "enableRLS")
			.sort();
		expect(columns).toEqual(
			[
				"bytes",
				"clientIp",
				"durationMs",
				"host",
				"id",
				"method",
				"nodeId",
				"organizationId",
				"path",
				"router",
				"serviceId",
				"status",
				"ts",
				"variant",
				"revision",
			].sort(),
		);
		const rows = await h.db.db.select().from(requestLog);
		expect(rows.some((r) => r.path.includes("?") || r.path.includes("#"))).toBe(false);
		expect(rows.every((r) => r.clientIp.endsWith(".0") || r.clientIp === "")).toBe(true);
	});

	it("adds batches into per minute counters and a mergeable latency histogram", async () => {
		const ing = ingest();
		now = Date.now();
		const minute = Math.floor(now / MINUTE) * MINUTE - 10 * MINUTE;
		const batch = (n: number, over: Partial<AccessRecord>) =>
			Array.from({ length: n }, () =>
				record({ ts: minute + 1000, router: routerOf(webA), ...over }),
			);
		ing.record({ id: nodeA, organizationId: orgA }, batch(90, { durationMs: 8, status: 200 }));
		await ing.flush();
		ing.record({ id: nodeA, organizationId: orgA }, [
			...batch(6, { durationMs: 900, status: 502 }),
			...batch(4, { durationMs: 900, status: 404 }),
		]);
		await ing.flush();
		const [row] = await h.db.db
			.select()
			.from(requestMinute)
			.where(eq(requestMinute.minute, new Date(minute)));
		expect(row).toMatchObject({ total: 100, status2xx: 90, status4xx: 4, status5xx: 6 });
		expect(row?.latencyHist.reduce((a, b) => a + b, 0)).toBe(100);

		const summary = await ownerA.caller.requests.summary({
			serviceId: webA,
			from: new Date(minute - MINUTE).toISOString(),
			to: new Date(minute + 5 * MINUTE).toISOString(),
		});
		expect(summary).toMatchObject({ total: 100, status2xx: 90, status4xx: 4, status5xx: 6 });
		expect(summary.errorRate).toBeCloseTo(0.06);
		expect(summary.p50Ms ?? 99).toBeLessThanOrEqual(10);
		expect(summary.p95Ms ?? 0).toBeGreaterThan(500);
		expect(summary.topServices).toEqual([]);

		const series = await ownerA.caller.requests.series({
			serviceId: webA,
			from: new Date(minute - 5 * MINUTE).toISOString(),
			to: new Date(minute + 5 * MINUTE).toISOString(),
		});
		const lengths = new Set(
			[
				series.t,
				series.requests,
				series.status2xx,
				series.status3xx,
				series.status4xx,
				series.status5xx,
				series.errorRate,
				series.p50Ms,
				series.p95Ms,
			].map((a) => a.length),
		);
		expect([...lengths]).toHaveLength(1);
		expect(series.stepSec % 60).toBe(0);
		expect(series.requests.reduce((a, b) => a + b, 0)).toBe(100);
		const at = series.t.indexOf(minute);
		expect(series.errorRate[at]).toBeCloseTo(0.06);
		expect(series.p95Ms[at] ?? 0).toBeGreaterThan(500);
		expect(series.p50Ms.filter((v) => v !== null).length).toBe(1);
	});

	it("summarises the organization: top services and where logs come from", async () => {
		const wide = {
			from: new Date(Date.now() - 3_600_000).toISOString(),
			to: new Date(Date.now() + MINUTE).toISOString(),
		};
		const summary = await ownerA.caller.requests.summary(wide);
		expect(summary.topServices.map((s) => s.serviceId)).toContain(webA);
		expect(summary.topServices.every((s) => [webA, apiA].includes(s.serviceId))).toBe(true);
		expect(summary.sources.map((s) => s.nodeId).sort()).toEqual([nodeA, nodeA2].sort());
		expect(summary.sources.find((s) => s.nodeId === nodeA)?.lastRequestAt).not.toBeNull();
		expect(summary.sources.find((s) => s.nodeId === nodeA2)?.lastRequestAt).toBeNull();
		expect(summary.sources.find((s) => s.nodeId === nodeA)?.runtime).toBe("docker");
	});

	it("lists recent requests with filters and cursor pagination", async () => {
		const ing = ingest();
		now = Date.now();
		const paths = ["/orders/1", "/orders/2", "/100%_sure", "/health", "/orders/3"];
		ing.record(
			{ id: nodeA, organizationId: orgA },
			paths.map((path, i) =>
				record({
					ts: now + i,
					router: routerOf(apiA),
					host: "api.alpha.example.com",
					path,
					status: i === 3 ? 500 : 200,
				}),
			),
		);
		await ing.flush();
		const page1 = await ownerA.caller.requests.recent({ serviceId: apiA, limit: 2 });
		expect(page1.items).toHaveLength(2);
		expect(page1.items.every((r) => r.serviceId === apiA && r.serviceName === "api")).toBe(true);
		expect(page1.nextCursor).not.toBeNull();
		const page2 = await ownerA.caller.requests.recent({
			serviceId: apiA,
			limit: 50,
			cursor: page1.nextCursor ?? "",
		});
		const ids = [...page1.items, ...page2.items].map((r) => r.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toEqual([...ids].sort((a, b) => b - a));
		expect(page2.nextCursor).toBeNull();

		const sub = await ownerA.caller.requests.recent({ serviceId: apiA, path: "ORDERS" });
		expect(sub.items.map((r) => r.path).sort()).toEqual(["/orders/1", "/orders/2", "/orders/3"]);
		// A percent sign in the filter is a percent sign, not a wildcard.
		const literal = await ownerA.caller.requests.recent({ serviceId: apiA, path: "100%_" });
		expect(literal.items.map((r) => r.path)).toEqual(["/100%_sure"]);
		const errors = await ownerA.caller.requests.recent({ serviceId: apiA, statusClass: "5xx" });
		expect(errors.items.map((r) => r.path)).toEqual(["/health"]);
		const old = await ownerA.caller.requests.recent({
			to: new Date(Date.now() - 24 * 3_600_000).toISOString(),
		});
		expect(old.items).toEqual([]);
		const unrouted = await ownerA.caller.requests.recent({ unrouted: true });
		expect(unrouted.items.length).toBeGreaterThan(0);
		expect(unrouted.items.every((r) => r.serviceId === null)).toBe(true);
		const onNode = await ownerA.caller.requests.recent({ nodeId: nodeA2 });
		expect(onNode.items).toEqual([]);
		expect(await codeOf(() => ownerA.caller.requests.recent({ cursor: "!!not-a-cursor" }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() => ownerA.caller.requests.recent({ serviceId: apiA, unrouted: true })),
		).toBe("BAD_REQUEST");
	});

	it("keeps organizations apart: a foreign service, node or row looks like it does not exist", async () => {
		for (const fn of [
			() => ownerB.caller.requests.summary({ serviceId: webA }),
			() => ownerB.caller.requests.series({ serviceId: webA }),
			() => ownerB.caller.requests.recent({ serviceId: webA }),
			() => ownerB.caller.requests.recent({ nodeId: nodeA }),
		]) {
			expect(await codeOf(fn)).toBe("NOT_FOUND");
		}
		const own = await ownerB.caller.requests.recent({});
		expect(own.items).toEqual([]);
		const summary = await ownerB.caller.requests.summary({});
		expect(summary.total).toBe(0);
		expect(summary.sources.map((s) => s.nodeId)).toEqual([nodeB]);
		expect(summary.sources[0]?.lastRequestAt).toBeNull();
		// B's service never received a record, so it has no aggregates either.
		expect(
			(await ownerB.caller.requests.series({ serviceId: webB })).requests.every((n) => n === 0),
		).toBe(true);
	});

	it("needs logs:read: developers read, viewers and unauthenticated callers do not", async () => {
		expect((await developerA.caller.requests.summary({})).total).toBeGreaterThan(0);
		for (const fn of [
			() => viewerA.caller.requests.summary({}),
			() => viewerA.caller.requests.series({}),
			() => viewerA.caller.requests.recent({}),
			() => h.anon.requests.recent({}),
		]) {
			expect(["FORBIDDEN", "UNAUTHORIZED"]).toContain(await codeOf(fn));
		}
	});

	it("limits a node's rate, bounds the buffer and clamps request times", async () => {
		const ing = ingest({ nodeRatePerSecond: 1, nodeBurst: 5, maxBuffered: 4 });
		now = Date.now();
		const accepted = ing.record(
			{ id: nodeA, organizationId: orgA },
			Array.from({ length: 20 }, (_, i) => record({ ts: now, path: `/limited/${i}` })),
		);
		expect(accepted).toBe(5);
		await ing.flush();
		const stored = await h.db.db.select().from(requestLog).where(eq(requestLog.nodeId, nodeA));
		// Of the five accepted, the buffer kept the newest four.
		expect(stored.filter((r) => r.path.startsWith("/limited/"))).toHaveLength(4);

		const clamp = ingest();
		clamp.record({ id: nodeA, organizationId: orgA }, [
			record({ ts: now + 3_600_000, path: "/future" }),
			record({ ts: now - 30 * 86_400_000, path: "/ancient" }),
		]);
		await clamp.flush();
		const clamped = await h.db.db.select().from(requestLog).where(eq(requestLog.nodeId, nodeA));
		for (const path of ["/future", "/ancient"]) {
			const row = clamped.find((r) => r.path === path);
			expect(Math.abs((row?.ts.getTime() ?? 0) - now)).toBeLessThan(1000);
		}
	});

	it("removes aggregates after seven days and trims the ring per organization", async () => {
		const cutoffNow = new Date();
		await h.db.db.insert(requestMinute).values({
			organizationId: orgA,
			serviceId: webA,
			minute: new Date(cutoffNow.getTime() - 8 * 86_400_000),
			total: 1,
			latencyHist: new Array<number>(LATENCY_BUCKETS).fill(0),
		});
		const before = await h.db.db.select().from(requestMinute);
		expect(before.length).toBeGreaterThan(1);
		const result = await pruneRequests(
			h.deps.db,
			{ aggregateDays: 7, maxRowsPerOrg: 3, logDays: 7 },
			cutoffNow,
		);
		expect(result.minutes).toBe(1);
		expect(
			(await h.db.db.select().from(requestMinute)).every(
				(m) => m.minute.getTime() > cutoffNow.getTime() - 7 * 86_400_000,
			),
		).toBe(true);
		const kept = await h.db.db.select().from(requestLog).where(eq(requestLog.organizationId, orgA));
		expect(kept).toHaveLength(3);
		// The newest rows survive, and the other organization is untouched by A's cap.
		const all = await h.db.db.select().from(requestLog);
		expect(all.filter((r) => r.organizationId === orgA)).toHaveLength(3);
		const old = await pruneRequests(
			h.deps.db,
			{ aggregateDays: 7, maxRowsPerOrg: 1000, logDays: 0 },
			new Date(Date.now() + 86_400_000),
		);
		expect(old.logs).toBe(3);
		expect(await h.db.db.select().from(requestLog)).toHaveLength(0);
		expect(newId("req")).toMatch(/^req_/);
	});
});

describe("access.log over the agent socket", () => {
	let h: Harness;
	let owner: Actor;
	let gw: RunningGateway;
	let orgId: string;
	let identity: Identity;
	let serviceId: string;
	let projectSlug: string;
	let envSlug: string;
	let orgSlug: string;

	beforeAll(async () => {
		const port = await freePort();
		const url = `https://127.0.0.1:${port}`;
		h = await createHarness({ WCWS_GATEWAY_URL: url });
		orgId = await h.createOrg("Wire");
		owner = await h.addUser(orgId, "owner");
		gw = await startGateway(h.deps, {
			enrollPerMinute: 100,
			requests: { flushMs: 50, routeTtlMs: 0 },
		});
		const { token } = await owner.caller.node.createEnrollToken({
			name: "wire-node",
			runtime: "docker",
		});
		identity = await enrollAgent(token);
		const socket = await connectOk(url, identity);
		await waitUntil(() => gw.hub.isOnline(identity.agentId), "online");
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(identity.agentId, {
					domains: [{ host: "wire.example.com", port: 80, path: "/", https: false }],
				}),
			})
		).id;
		projectSlug = project.slug;
		envSlug = env.slug;
		orgSlug =
			(await h.db.db.select().from(organization).where(eq(organization.id, orgId)))[0]?.slug ?? "";
		const name = routerName(
			{ orgSlug, projectSlug, environmentSlug: envSlug, name: "web", workloadId: serviceId },
			0,
		);
		socket.send({
			type: "event",
			event: "access.log",
			dropped: 0,
			records: [record({ router: name, host: "wire.example.com", path: "/from-the-wire" })],
		});
		// A record that fails validation closes the connection instead of being stored.
		const bad = await connectOk(url, identity);
		bad.send({
			type: "event",
			event: "access.log",
			dropped: 0,
			records: [record({ path: "/leak?token=1" })],
		});
		expect((await bad.waitClosed()).code).toBe(1008);
	});
	afterAll(async () => {
		await gw.close();
		await h.close();
	});

	it("stores what a connected agent sends, attributed to its service, and nothing invalid", async () => {
		await waitUntil(async () => {
			await gw.requests.flush();
			return (await h.db.db.select().from(requestLog)).length > 0;
		}, "records to be stored");
		const rows = await h.db.db.select().from(requestLog);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			serviceId,
			organizationId: orgId,
			nodeId: identity.agentId,
			path: "/from-the-wire",
		});
		expect(rows.some((r) => r.path.includes("token"))).toBe(false);
	});
});
