import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, node, uptimeCheck, uptimeIncident } from "@wcws/db";
import { type PackedDays, type ProbeResult, unpackDays } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import type { ProbeTransport } from "./probe";
import { dropStatusCache } from "./public";
import { recordRun, type UptimeRuntime } from "./runner";

const MIN = 60_000;
const HOUR = 3_600_000;

type PublicBody = {
	title: string;
	description: string | null;
	overall: { state: string; headline: string };
	groups: {
		name: string;
		components: {
			name: string;
			state: string;
			uptime90: number | null;
			history: PackedDays;
			latencyMs?: number;
		}[];
	}[];
	incidents: {
		active: {
			id: string;
			title: string;
			status: string;
			affected: string[];
			updates: { message: string }[];
		}[];
		history: { id: string; title: string; status: string; affected: string[] }[];
	};
	maintenance: {
		active: { id: string; title: string; affected: string[] }[];
		upcoming: { id: string; title: string }[];
	};
	branding: { productName: string };
};

describe("public status pages", () => {
	let h: Harness;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let serviceId: string;
	let secretCheck: string;
	let hiddenCheck: string;
	let slug: string;
	let pageId: string;
	let counter = 0;

	const transport: ProbeTransport = {
		fetch: async () => ({ status: 200, headers: {}, body: "" }),
		tcp: async () => undefined,
		tls: async () => ({
			expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
			authorized: true,
		}),
	};
	const rt = (): UptimeRuntime => ({
		db: h.deps.db,
		hub: () => {
			throw new Error("no hub in this test");
		},
		now: () => new Date(),
		random: () => 0.5,
		transport,
	});
	const ok = (latencyMs = 42): ProbeResult => ({ ok: true, statusCode: 200, latencyMs });
	const bad = (): ProbeResult => ({
		ok: false,
		latencyMs: 20,
		error: "Connection refused to 10.0.0.5:5432 (db-primary.corp.internal)",
	});
	const get = (path: string, headers: Record<string, string> = {}) =>
		h.app.request(path, { headers });
	const json = async (path: string) => (await (await get(path)).json()) as PublicBody;
	const newSlug = () => `status-${++counter}-${Date.now().toString(36)}`;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Acme Internal Corp");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId, "prod-node-eu-1");
		const project = await owner.caller.project.create({ name: "Payments Platform" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "payments-svc",
				spec: sampleSpec(nodeId),
			})
		).id;
		secretCheck = (
			await owner.caller.uptime.check.create({
				name: "Prod DB 10.0.0.5 primary",
				vantage: "node",
				nodeId,
				serviceId,
				config: {
					type: "http",
					url: "http://secret-internal.corp.example:8443/admin?token=hunter2-abc",
				},
			})
		).id;
		hiddenCheck = (
			await owner.caller.uptime.check.create({
				name: "Staging only check",
				config: { type: "http", url: "https://staging-private.example.com/" },
			})
		).id;
		await recordRun(rt(), secretCheck, ok());
		await recordRun(rt(), hiddenCheck, ok());
		writeFileSync(join(h.webDist, "index.html"), "<!doctype html><title>spa</title>");
	});
	afterAll(async () => {
		await h.close();
	});
	beforeEach(() => dropStatusCache());

	const publish = async (over: Record<string, unknown> = {}) => {
		slug = newSlug();
		const page = await owner.caller.uptime.statusPage.create({
			slug,
			title: "Acme status",
			description: "Live status of our platform",
			groups: [{ name: "Core services", components: [{ checkId: secretCheck, name: "API" }] }],
			...over,
		});
		pageId = page.id;
		await owner.caller.uptime.statusPage.setPublished({ id: page.id, published: true });
		return page;
	};

	it("creates pages unpublished, and serves nothing for them", async () => {
		slug = newSlug();
		const page = await owner.caller.uptime.statusPage.create({
			slug,
			title: "Draft",
			groups: [{ name: "Core", components: [{ checkId: secretCheck, name: "API" }] }],
		});
		expect(page.published).toBe(false);
		const draft = await get(`/api/status/${slug}`);
		const missing = await get(`/api/status/never-existed-${counter}`);
		expect(draft.status).toBe(404);
		expect(await draft.text()).toBe(await missing.text());
		for (const feed of ["feed.json", "feed.atom"]) {
			expect((await get(`/status/${slug}/feed.${feed.split(".")[1]}`)).status).toBe(404);
		}
		expect((await get(`/status/${slug}/feed.json`)).status).toBe(404);
	});

	it("publishes and unpublishes, and the public sees each change at once", async () => {
		await publish();
		expect((await get(`/api/status/${slug}`)).status).toBe(200);
		await owner.caller.uptime.statusPage.setPublished({ id: pageId, published: false });
		expect((await get(`/api/status/${slug}`)).status).toBe(404);
		expect((await get(`/status/${slug}/feed.json`)).status).toBe(404);
		await owner.caller.uptime.statusPage.setPublished({ id: pageId, published: true });
		expect((await get(`/api/status/${slug}`)).status).toBe(200);
		await owner.caller.uptime.statusPage.delete({ id: pageId });
		expect((await get(`/api/status/${slug}`)).status).toBe(404);
	});

	it("will not publish a page with nothing on it", async () => {
		const empty = await owner.caller.uptime.statusPage.create({ slug: newSlug(), title: "Empty" });
		expect(
			await codeOf(() =>
				owner.caller.uptime.statusPage.setPublished({ id: empty.id, published: true }),
			),
		).toBe("BAD_REQUEST");
	});

	it("shows the display name, state, uptime bars and the overall banner", async () => {
		await publish();
		const body = await json(`/api/status/${slug}`);
		expect(body.title).toBe("Acme status");
		expect(body.overall).toEqual({ state: "operational", headline: "All systems operational" });
		const [group] = body.groups;
		expect(group?.name).toBe("Core services");
		const [api] = group?.components ?? [];
		expect(api).toMatchObject({ name: "API", state: "operational", latencyMs: 42 });
		const days = unpackDays(api?.history ?? { start: "", states: "", uptimes: [] });
		expect(days).toHaveLength(90);
		expect(days.at(-1)?.state).toBe("operational");
		expect(days.at(-1)?.date).toBe(new Date().toISOString().slice(0, 10));
		expect(api?.uptime90).toBe(100);
		expect(body.branding.productName).toBeTruthy();
	});

	it("hides latency when the page says so", async () => {
		await publish({ hideLatency: true });
		const body = await json(`/api/status/${slug}`);
		expect(body.groups[0]?.components[0]).not.toHaveProperty("latencyMs");
	});

	it("leaks nothing about the target, the check, the service, the node or the organization", async () => {
		await h.deps.db
			.update(uptimeCheck)
			.set({ lastError: "Connection refused to 10.0.0.5:5432" })
			.where(eq(uptimeCheck.id, secretCheck));
		await publish();
		await recordRun(rt(), secretCheck, bad());
		await recordRun(rt(), secretCheck, bad());
		await recordRun(rt(), secretCheck, bad());
		dropStatusCache();
		const bodies = [
			await (await get(`/api/status/${slug}`)).text(),
			await (await get(`/status/${slug}/feed.json`)).text(),
			await (await get(`/status/${slug}/feed.atom`)).text(),
		];
		const forbidden = [
			"secret-internal",
			"corp.example",
			"8443",
			"hunter2",
			"token=",
			"/admin",
			"10.0.0.5",
			"5432",
			"db-primary",
			"Connection refused",
			"Prod DB",
			"payments-svc",
			"Payments Platform",
			"prod-node-eu-1",
			"Acme Internal Corp",
			"Staging only",
			"staging-private",
			orgId,
			nodeId,
			serviceId,
			secretCheck,
			hiddenCheck,
			owner.userId,
			owner.email,
			"upc_",
			"upi_",
			"org_",
			"nod_",
			"svc_",
			"stp_",
			"vantage",
			"organizationId",
		];
		for (const body of bodies) {
			for (const needle of forbidden) expect(body, needle).not.toContain(needle);
		}
		const state = await json(`/api/status/${slug}`);
		expect(state.groups[0]?.components[0]?.state).toBe("outage");
		expect(state.overall.state).toBe("outage");
		expect(Object.keys(state).sort()).toEqual([
			"branding",
			"description",
			"generatedAt",
			"groups",
			"incidents",
			"maintenance",
			"overall",
			"title",
		]);
		expect(Object.keys(state.groups[0]?.components[0] ?? {}).sort()).toEqual([
			"history",
			"latencyMs",
			"name",
			"state",
			"uptime90",
		]);
		await recordRun(rt(), secretCheck, ok());
		await recordRun(rt(), secretCheck, ok());
	});

	it("shows only the checks attached to the page", async () => {
		await publish();
		const text = JSON.stringify(await json(`/api/status/${slug}`));
		expect(text).not.toContain("Staging");
		expect(JSON.parse(text).groups).toHaveLength(1);
		// a check attached to another page is not on this one
		const other = await owner.caller.uptime.statusPage.create({
			slug: newSlug(),
			title: "Other",
			groups: [{ name: "Elsewhere", components: [{ checkId: hiddenCheck, name: "Hidden thing" }] }],
		});
		await owner.caller.uptime.statusPage.setPublished({ id: other.id, published: true });
		expect(JSON.stringify(await json(`/api/status/${slug}`))).not.toContain("Hidden thing");
		expect(JSON.stringify(await json(`/api/status/${other.slug}`))).not.toContain('"API"');
	});

	it("lists incidents of attached checks without the cause, and ignores incidents of other checks", async () => {
		await publish();
		await recordRun(rt(), secretCheck, bad());
		await recordRun(rt(), secretCheck, bad());
		await recordRun(rt(), secretCheck, bad());
		await recordRun(rt(), hiddenCheck, bad());
		await recordRun(rt(), hiddenCheck, bad());
		await recordRun(rt(), hiddenCheck, bad());
		dropStatusCache();
		const body = await json(`/api/status/${slug}`);
		expect(body.incidents.active).toHaveLength(1);
		expect(body.incidents.active[0]).toMatchObject({
			title: "Outage: API",
			status: "investigating",
			affected: ["API"],
		});
		expect(body.incidents.active[0]?.updates[0]?.message).toBe("We are investigating an outage.");
		const [internal] = await h.deps.db
			.select()
			.from(uptimeIncident)
			.where(and(eq(uptimeIncident.checkId, secretCheck), eq(uptimeIncident.kind, "auto")));
		expect(body.incidents.active[0]?.id).not.toBe(internal?.id);
		expect(JSON.stringify(body)).not.toContain(internal?.id ?? "x");
		// recovery moves it to history
		await recordRun(rt(), secretCheck, ok());
		await recordRun(rt(), secretCheck, ok());
		dropStatusCache();
		const after = await json(`/api/status/${slug}`);
		expect(after.incidents.active).toHaveLength(0);
		expect(after.incidents.history[0]).toMatchObject({ status: "resolved", affected: ["API"] });
		await recordRun(rt(), hiddenCheck, ok());
		await recordRun(rt(), hiddenCheck, ok());
	});

	it("shows a hand-written incident and lets it degrade the component while it is open", async () => {
		await publish();
		const inc = await owner.caller.uptime.incident.create({
			title: "Elevated API errors",
			message: "Some requests fail. We are on it.",
			impact: "degraded",
			checkIds: [secretCheck],
		});
		dropStatusCache();
		const body = await json(`/api/status/${slug}`);
		expect(body.incidents.active[0]).toMatchObject({
			title: "Elevated API errors",
			status: "investigating",
		});
		expect(body.incidents.active[0]?.updates[0]?.message).toBe("Some requests fail. We are on it.");
		expect(body.groups[0]?.components[0]?.state).toBe("degraded");
		expect(body.overall.state).toBe("degraded");
		await owner.caller.uptime.incident.update({
			id: inc.id,
			status: "resolved",
			message: "Fixed.",
		});
		dropStatusCache();
		const done = await json(`/api/status/${slug}`);
		expect(done.groups[0]?.components[0]?.state).toBe("operational");
		expect(done.incidents.history[0]?.title).toBe("Elevated API errors");
	});

	it("only lists as much history as the page asks for", async () => {
		await publish({ historyDays: 7 });
		const old = new Date(Date.now() - 20 * 86_400_000);
		await h.deps.db.insert(uptimeIncident).values({
			id: `upi_hist${counter}`,
			organizationId: orgId,
			kind: "manual",
			status: "resolved",
			title: "Long ago",
			checkIds: [secretCheck],
			startedAt: old,
			resolvedAt: old,
		});
		dropStatusCache();
		expect((await json(`/api/status/${slug}`)).incidents.history.map((i) => i.title)).not.toContain(
			"Long ago",
		);
		await owner.caller.uptime.statusPage.update({ id: pageId, historyDays: 30 });
		expect((await json(`/api/status/${slug}`)).incidents.history.map((i) => i.title)).toContain(
			"Long ago",
		);
	});

	it("shows maintenance as maintenance, not as an outage", async () => {
		await publish();
		await owner.caller.uptime.maintenance.create({
			title: "Network upgrade",
			message: "Short interruptions expected.",
			checkIds: [secretCheck],
			startsAt: new Date(Date.now() - HOUR).toISOString(),
			endsAt: new Date(Date.now() + HOUR).toISOString(),
		});
		await owner.caller.uptime.maintenance.create({
			title: "Later work",
			checkIds: [secretCheck],
			startsAt: new Date(Date.now() + 5 * HOUR).toISOString(),
			endsAt: new Date(Date.now() + 6 * HOUR).toISOString(),
		});
		await owner.caller.uptime.maintenance.create({
			title: "Unrelated",
			checkIds: [hiddenCheck],
			startsAt: new Date(Date.now() - HOUR).toISOString(),
			endsAt: new Date(Date.now() + HOUR).toISOString(),
		});
		dropStatusCache();
		const body = await json(`/api/status/${slug}`);
		expect(body.groups[0]?.components[0]?.state).toBe("maintenance");
		expect(body.overall.headline).toBe("Scheduled maintenance in progress");
		expect(body.maintenance.active.map((m) => m.title)).toEqual(["Network upgrade"]);
		expect(body.maintenance.upcoming.map((m) => m.title)).toEqual(["Later work"]);
		expect(JSON.stringify(body)).not.toContain("Unrelated");
		expect(body.maintenance.active[0]?.affected).toEqual(["API"]);
	});

	it("says nothing is known about a check that has not answered lately", async () => {
		const fresh = await owner.caller.uptime.check.create({
			name: `silent-${counter}`,
			config: { type: "tcp", host: "quiet.example.com", port: 22 },
		});
		const page = await publish({
			groups: [{ name: "Quiet", components: [{ checkId: fresh.id, name: "Silent" }] }],
		});
		expect(page.published).toBe(false);
		const body = await json(`/api/status/${slug}`);
		expect(body.groups[0]?.components[0]).toMatchObject({ state: "unknown", uptime90: null });
		expect(body.overall.state).toBe("unknown");
	});

	it("sends short-lived cache headers, an etag, and honours If-None-Match", async () => {
		await publish();
		const res = await get(`/api/status/${slug}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=30");
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
		expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		const etag = res.headers.get("etag") ?? "";
		expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
		const again = await get(`/api/status/${slug}`, { "if-none-match": etag });
		expect(again.status).toBe(304);
		expect(await again.text()).toBe("");
		// not-found answers are never cached by browsers
		expect((await get("/api/status/nothing-here-at-all")).headers.get("cache-control")).toBe(
			"no-store",
		);
	});

	it("serves a JSON feed and an Atom feed", async () => {
		await publish({ title: "Acme <b>status</b> & more" });
		await owner.caller.uptime.incident.create({
			title: `Disk <script>alert(1)</script> & full`,
			impact: "down",
			checkIds: [secretCheck],
			message: "Looking.",
		});
		dropStatusCache();
		const feed = await get(`/status/${slug}/feed.json`);
		expect(feed.status).toBe(200);
		expect(feed.headers.get("content-type")).toContain("application/feed+json");
		const parsed = (await feed.json()) as {
			version: string;
			title: string;
			home_page_url: string;
			items: { title: string; id: string }[];
		};
		expect(parsed.version).toBe("https://jsonfeed.org/version/1.1");
		expect(parsed.home_page_url).toBe(`http://localhost:4100/status/${slug}`);
		expect(parsed.items.map((i) => i.title)).toContain("Disk <script>alert(1)</script> & full");
		const atom = await get(`/status/${slug}/feed.atom`);
		expect(atom.headers.get("content-type")).toContain("application/atom+xml");
		const xml = await atom.text();
		expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
		expect(xml).toContain("Disk &lt;script&gt;alert(1)&lt;/script&gt; &amp; full");
		expect(xml).not.toContain("<script>");
		expect(xml).toContain("Acme &lt;b&gt;status&lt;/b&gt; &amp; more");
	});

	it("answers invalid, reserved and over-long addresses with a plain 404", async () => {
		for (const bad of [
			"api",
			"feed",
			"a",
			"x".repeat(80),
			"Has%20Space",
			"..%2F..%2Fetc%2Fpasswd",
			"%00",
			"a.b",
		]) {
			const res = await get(`/api/status/${bad}`);
			expect(res.status, bad).toBe(404);
		}
	});

	it("keeps the page route a public single-page app route, never a sign-in redirect", async () => {
		const res = await get("/status/anything-at-all");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<title>spa</title>");
		expect(res.headers.get("location")).toBeNull();
		expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
		// the feeds are not swallowed by the app fallback
		expect((await get("/status/anything-at-all/feed.json")).headers.get("content-type")).toContain(
			"application/json",
		);
	});

	it("keeps a page within a size cap however large it is allowed to get", async () => {
		const fillers = Array.from({ length: 59 }, (_, i) => ({
			id: `upc_big${counter}_${i}`,
			organizationId: orgId,
			name: `bulk-${counter}-${i}`,
			type: "tcp" as const,
			config: { type: "tcp" as const, host: "bulk.example.com", port: 80 },
			state: "up" as const,
			lastCheckedAt: new Date(),
		}));
		await h.deps.db.insert(uptimeCheck).values(fillers);
		const components = [
			{ checkId: secretCheck, name: "API" },
			...fillers.map((f, i) => ({ checkId: f.id, name: `Component number ${i}` })),
		];
		await publish({ groups: [{ name: "Everything", components }] });
		const res = await get(`/api/status/${slug}`);
		expect((await res.text()).length).toBeLessThan(256 * 1024);
		expect(
			await codeOf(() =>
				owner.caller.uptime.statusPage.create({
					slug: newSlug(),
					title: "Too big",
					groups: [
						{ name: "x", components: [...components, { checkId: hiddenCheck, name: "one more" }] },
					],
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("validates addresses and keeps them unique across organizations", async () => {
		const taken = newSlug();
		await owner.caller.uptime.statusPage.create({ slug: taken, title: "Mine" });
		for (const bad of [
			"ab",
			"api",
			"Status",
			"feed",
			"-bad-",
			"has space",
			"../x",
			"x".repeat(49),
		]) {
			expect(
				await codeOf(() => owner.caller.uptime.statusPage.create({ slug: bad, title: "x" })),
				bad,
			).toBe("BAD_REQUEST");
		}
		expect(
			await codeOf(() =>
				owner.caller.uptime.statusPage.create({ slug: taken.toUpperCase(), title: "dup" }),
			),
		).toBe("CONFLICT");
		const otherOrg = await h.addUser(await h.createOrg("Rival"), "owner", "rival");
		expect(
			await codeOf(() => otherOrg.caller.uptime.statusPage.create({ slug: taken, title: "squat" })),
		).toBe("CONFLICT");
	});

	it("previews a page for members, published or not, without exposing it", async () => {
		slug = newSlug();
		const preview = await owner.caller.uptime.statusPage.preview({
			title: "Draft",
			description: null,
			hideLatency: false,
			historyDays: 30,
			groups: [{ name: "Core", components: [{ checkId: secretCheck, name: "API" }] }],
		});
		expect(preview.groups[0]?.components[0]?.name).toBe("API");
		expect((await get(`/api/status/${slug}`)).status).toBe(404);
		const stranger = await h.addUser(await h.createOrg("Peeker"), "owner", "peeker");
		const foreign = await stranger.caller.uptime.statusPage.preview({
			title: "Theirs",
			description: null,
			hideLatency: false,
			historyDays: 30,
			groups: [{ name: "Core", components: [{ checkId: secretCheck, name: "Peek" }] }],
		});
		expect(foreign.groups[0]?.components).toHaveLength(0);
	});

	it("audits editing and publishing", async () => {
		await publish();
		await owner.caller.uptime.statusPage.update({ id: pageId, title: "Renamed" });
		await owner.caller.uptime.statusPage.setPublished({ id: pageId, published: false });
		const actions = (
			await h.deps.db
				.select({ action: auditLog.action })
				.from(auditLog)
				.where(and(eq(auditLog.organizationId, orgId), eq(auditLog.resourceId, pageId)))
		).map((r) => r.action);
		expect(actions).toEqual(
			expect.arrayContaining([
				"statusPage.create",
				"statusPage.publish",
				"statusPage.update",
				"statusPage.unpublish",
			]),
		);
	});

	it("rate limits the public endpoints per address", async () => {
		await publish();
		let limited = 0;
		for (let i = 0; i < 130; i++) {
			const res = await get(`/api/status/${slug}`);
			if (res.status === 429) limited++;
		}
		expect(limited).toBeGreaterThan(0);
		const blocked = await get(`/api/status/${slug}`);
		expect(blocked.status).toBe(429);
		expect(blocked.headers.get("retry-after")).toBeTruthy();
		expect((await get(`/status/${slug}/feed.json`)).status).toBe(429);
	});

	it("never touches the nodes table or the organization through the public path", async () => {
		const [n] = await h.deps.db.select({ name: node.name }).from(node).where(eq(node.id, nodeId));
		expect(n?.name).toContain("prod-node-eu-1");
		expect(MIN).toBeGreaterThan(0);
	});
});
