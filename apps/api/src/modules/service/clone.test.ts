import { auditLog, deployment, node, secret, service } from "@wcws/db";
import type { ServiceSpec } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { copyHost, type HostChecks, regenerateHosts } from "./clone";

const SECRET_VALUE = "s3cret-value-xyz-9f31";

const baseSpec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
	source: { type: "image", image: "nginx:1.27.2" },
	nodeId: "nod_x",
	replicas: 1,
	env: {},
	secretEnv: [],
	databaseLinks: [],
	ports: [{ container: 80, protocol: "tcp" }],
	resources: { cpuMillis: 500, memoryMiB: 512 },
	volumes: [],
	domains: [],
	redirects: [],
	wwwRedirect: "none",
	configMounts: [],
	strategy: { type: "rolling", canaryPercent: 10, healthGateSec: 60, autoRollback: true },
	security: {
		profile: "restricted",
		runAsUser: 10001,
		runAsGroup: 10001,
		readOnlyRootFilesystem: false,
		allowPrivilegeEscalation: false,
		capabilitiesAdd: [],
	},
	exposure: "public",
	ulimits: [],
	restartPolicy: "unless-stopped",
	extraNetworks: [],
	...over,
});

const domain = (host: string, extra: Record<string, unknown> = {}) => ({
	host,
	port: 80,
	path: "/",
	https: true,
	...extra,
});

const checks = (takenDomains: string[], takenRedirects: string[] = []): HostChecks => ({
	domainTaken: async (host) => takenDomains.includes(host),
	redirectTaken: async (host) => takenRedirects.includes(host),
});

describe("copyHost", () => {
	it("suffixes the first label", () => {
		expect(copyHost("shop.example.com", 1)).toBe("shop-copy.example.com");
		expect(copyHost("shop.example.com", 2)).toBe("shop-copy-2.example.com");
		expect(copyHost("shop.example.com", 13)).toBe("shop-copy-13.example.com");
		expect(copyHost("localhost", 1)).toBe("localhost-copy");
	});

	it("keeps the label and the whole name within DNS limits", () => {
		const long = `${"a".repeat(63)}.example.com`;
		const label = copyHost(long, 2).split(".")[0] ?? "";
		expect(label).toHaveLength(63);
		expect(label.endsWith("-copy-2")).toBe(true);
		const wide = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(55)}`;
		expect(copyHost(wide, 1).length).toBeLessThanOrEqual(253);
	});
});

describe("regenerateHosts", () => {
	it("leaves free hosts alone", async () => {
		const spec = baseSpec({ domains: [domain("free.example.com")] });
		const out = await regenerateHosts(spec, checks([]));
		expect(out.spec.domains).toEqual(spec.domains);
		expect(out.clashes).toEqual([]);
	});

	it("renames a taken host and moves to -copy-2 when -copy is taken too", async () => {
		const spec = baseSpec({ domains: [domain("shop.example.com")] });
		const one = await regenerateHosts(spec, checks(["shop.example.com"]));
		expect(one.spec.domains[0]?.host).toBe("shop-copy.example.com");
		expect(one.clashes).toEqual([
			{ from: "shop.example.com", to: "shop-copy.example.com", certificateDropped: false },
		]);
		const two = await regenerateHosts(spec, checks(["shop.example.com", "shop-copy.example.com"]));
		expect(two.spec.domains[0]?.host).toBe("shop-copy-2.example.com");
	});

	it("renames several clashing hosts, all paths of one host together, and drops the certificate", async () => {
		const spec = baseSpec({
			domains: [
				domain("a.example.com", { certificateId: "cert_1" }),
				domain("a.example.com", { path: "/api", certificateId: "cert_1" }),
				domain("b.example.com", { certificateId: "cert_2" }),
				domain("c.example.com", { certificateId: "cert_3" }),
			],
		});
		const out = await regenerateHosts(spec, checks(["a.example.com", "b.example.com"]));
		expect(out.spec.domains.map((d) => d.host)).toEqual([
			"a-copy.example.com",
			"a-copy.example.com",
			"b-copy.example.com",
			"c.example.com",
		]);
		expect(out.spec.domains.map((d) => d.certificateId)).toEqual([
			undefined,
			undefined,
			undefined,
			"cert_3",
		]);
		expect(out.clashes).toEqual([
			{ from: "a.example.com", to: "a-copy.example.com", certificateDropped: true },
			{ from: "b.example.com", to: "b-copy.example.com", certificateDropped: true },
		]);
	});

	it("never picks a name the copy itself already uses", async () => {
		const spec = baseSpec({
			domains: [domain("a.example.com"), domain("a-copy.example.com")],
			redirects: [
				{
					fromHost: "a-copy-2.example.com",
					toUrl: "https://x.example.org/",
					permanent: true,
					preservePath: false,
				},
			],
		});
		const out = await regenerateHosts(spec, checks(["a.example.com"]));
		expect(out.spec.domains.map((d) => d.host)).toEqual([
			"a-copy-3.example.com",
			"a-copy.example.com",
		]);
	});

	it("follows a renamed host in redirect sources and targets and renames claimed redirect hosts", async () => {
		const spec = baseSpec({
			domains: [domain("app.example.com")],
			redirects: [
				{
					fromHost: "old.example.com",
					toUrl: "https://app.example.com/landing?x=1",
					permanent: true,
					preservePath: false,
				},
				{
					fromHost: "app.example.com",
					fromPath: "/legacy",
					toUrl: "https://elsewhere.example.org/",
					permanent: false,
					preservePath: false,
				},
			],
		});
		const out = await regenerateHosts(spec, checks(["app.example.com"], ["old.example.com"]));
		expect(out.spec.domains[0]?.host).toBe("app-copy.example.com");
		expect(out.spec.redirects[0]).toMatchObject({
			fromHost: "old-copy.example.com",
			toUrl: "https://app-copy.example.com/landing?x=1",
		});
		expect(out.spec.redirects[1]).toMatchObject({
			fromHost: "app-copy.example.com",
			toUrl: "https://elsewhere.example.org/",
		});
	});

	it("gives up with a conflict when no free name exists", async () => {
		const spec = baseSpec({ domains: [domain("a.example.com")] });
		await expect(
			regenerateHosts(spec, { domainTaken: async () => true, redirectTaken: async () => true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("service.clone", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;
	let orgId: string;
	let nodeA: string;
	let nodeB: string;
	let prod: string;
	let staging: string;
	let otherEnv: string;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Cloning");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		nodeA = await h.addNode(orgId, "a");
		nodeB = await h.addNode(orgId, "b");
		const project = await owner.caller.project.create({ name: "Storefront" });
		prod = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		staging = (await owner.caller.environment.create({ projectId: project.id, name: "Staging" }))
			.id;
		const otherOrg = await h.createOrg("Elsewhere");
		other = await h.addUser(otherOrg, "owner", "other");
		await h.addNode(otherOrg);
		const otherProject = await other.caller.project.create({ name: "Theirs" });
		otherEnv = (
			await other.caller.environment.create({ projectId: otherProject.id, name: "Production" })
		).id;
	});
	afterAll(async () => {
		await h.close();
	});

	const create = (environmentId: string, svcName: string, over: Record<string, unknown> = {}) =>
		owner.caller.service.create({
			environmentId,
			name: svcName,
			spec: sampleSpec(nodeA, over) as never,
		});

	it("copies the whole spec to a new revision 1 and deploys nothing", async () => {
		const src = await create(prod, name("web"), {
			replicas: 2,
			env: { LOG_LEVEL: "debug" },
			ports: [{ container: 8080, protocol: "tcp" }],
			resources: { cpuMillis: 750, memoryMiB: 1024 },
			volumes: [{ name: "uploads", mountPath: "/data", sizeGiB: 5 }],
			health: { type: "http", path: "/healthz", port: 8080 },
			strategy: { type: "bluegreen", autoRollback: false },
			configMounts: [{ mountPath: "/etc/web", files: [{ name: "app.conf", content: "a=1" }] }],
			exposure: "internal",
		});
		await owner.caller.service.setTriggers({
			id: src.id,
			autoDeploy: false,
			previewsEnabled: false,
		});
		// The source has a deployment; the clone must not inherit it.
		await h.db.db.insert(deployment).values({
			id: "dep_source_1",
			organizationId: orgId,
			serviceId: src.id,
			revisionId: src.currentRevisionId ?? "",
			status: "succeeded",
			trigger: "manual",
			nodeId: nodeA,
		});

		const cloneName = name("web-copy");
		const copy = await developer.caller.service.clone({ id: src.id, name: cloneName });
		expect(copy).toMatchObject({
			name: cloneName,
			environmentId: prod,
			kind: "app",
			nodeId: nodeA,
			currentRevision: 1,
			domainClashes: [],
			missingSecrets: [],
			needsSecrets: false,
		});

		const got = await owner.caller.service.get({ id: copy.id });
		expect(got.spec).toEqual(src.spec);
		expect(got).toMatchObject({
			currentRevision: 1,
			autoDeploy: false,
			previewsEnabled: false,
			desiredState: "running",
		});
		const revisions = await owner.caller.service.revisions({ serviceId: copy.id });
		expect(revisions.items).toHaveLength(1);
		expect(revisions.items[0]?.note).toBe(`Cloned from ${src.name}`);
		expect(
			await h.db.db.select().from(deployment).where(eq(deployment.serviceId, copy.id)),
		).toEqual([]);
		expect(
			(await h.db.db.select().from(service).where(eq(service.id, copy.id)))[0]?.stackId,
		).toBeNull();

		const trail = await owner.caller.audit.list({ action: "service.clone", resourceId: copy.id });
		expect(trail.items[0]?.metadata).toMatchObject({ sourceId: src.id, environmentId: prod });
	});

	it("rejects an existing name, a bad name and an unknown source", async () => {
		const src = await create(prod, name("dup"));
		expect(await codeOf(() => owner.caller.service.clone({ id: src.id, name: src.name }))).toBe(
			"CONFLICT",
		);
		expect(await codeOf(() => owner.caller.service.clone({ id: src.id, name: "Not A Slug" }))).toBe(
			"BAD_REQUEST",
		);
		expect(await codeOf(() => owner.caller.service.clone({ id: "svc_missing", name: "x" }))).toBe(
			"NOT_FOUND",
		);
		// The same name is fine in another environment.
		const moved = await owner.caller.service.clone({
			id: src.id,
			name: src.name,
			targetEnvironmentId: staging,
		});
		expect(moved.environmentId).toBe(staging);
	});

	it("regenerates clashing domains with -copy suffixes, once per clone, across environments", async () => {
		const host = `${name("shop")}.example.com`;
		const api = `${name("api")}.example.com`;
		const src = await create(prod, name("site"), {
			domains: [
				{ host, port: 80 },
				{ host: api, port: 80, path: "/v1" },
			],
		});
		const first = await owner.caller.service.clone({ id: src.id, name: name("site") });
		const [h1, a1] = [host.replace(/^([^.]+)/, "$1-copy"), api.replace(/^([^.]+)/, "$1-copy")];
		expect(first.domainClashes).toEqual([
			{ from: host, to: h1, certificateDropped: false },
			{ from: api, to: a1, certificateDropped: false },
		]);
		const second = await owner.caller.service.clone({ id: src.id, name: name("site") });
		expect(second.domainClashes.map((c) => c.to)).toEqual([
			host.replace(/^([^.]+)/, "$1-copy-2"),
			api.replace(/^([^.]+)/, "$1-copy-2"),
		]);
		// Cloning the clone steps over its own suffix, in another environment too.
		const third = await owner.caller.service.clone({
			id: first.id,
			name: name("site"),
			targetEnvironmentId: staging,
		});
		expect(third.domainClashes.map((c) => c.from)).toEqual([h1, a1]);
		const copied = await owner.caller.service.get({ id: third.id });
		expect(copied.spec.domains.map((d) => d.host)).toEqual(third.domainClashes.map((c) => c.to));
		expect(copied.spec.domains[1]?.path).toBe("/v1");
		// The original keeps its hosts.
		expect((await owner.caller.service.get({ id: src.id })).spec.domains[0]?.host).toBe(host);
	});

	it("renames redirect hosts the copy would otherwise steal", async () => {
		const host = `${name("land")}.example.com`;
		const legacy = `${name("legacy")}.example.com`;
		const src = await create(prod, name("redir"), {
			domains: [{ host, port: 80 }],
			redirects: [{ fromHost: legacy, toUrl: `https://${host}/`, permanent: true }],
		});
		const copy = await owner.caller.service.clone({ id: src.id, name: name("redir") });
		const got = await owner.caller.service.get({ id: copy.id });
		const renamed = host.replace(/^([^.]+)/, "$1-copy");
		expect(got.spec.domains[0]?.host).toBe(renamed);
		expect(got.spec.redirects[0]).toMatchObject({
			fromHost: legacy.replace(/^([^.]+)/, "$1-copy"),
			toUrl: `https://${renamed}/`,
		});
	});

	it("drops published ports and says so", async () => {
		await owner.caller.settings.update({ allowPublishedPorts: true });
		const src = await create(prod, name("pub"), {
			ports: [{ container: 9000, protocol: "tcp", publish: { hostPort: 39001 } }],
		});
		const copy = await owner.caller.service.clone({ id: src.id, name: name("pub") });
		expect(copy.publishedPortsDropped).toBe(1);
		const got = await owner.caller.service.get({ id: copy.id });
		expect(got.spec.ports).toEqual([{ container: 9000, protocol: "tcp" }]);
		await owner.caller.settings.update({ allowPublishedPorts: false });
	});

	describe("secrets", () => {
		const secretSpec = {
			secretEnv: [{ name: "DB_PASSWORD", secretName: "DB_PASS" }],
			env: { PUBLIC_URL: "https://example.com" },
		};
		let sourceId: string;

		beforeAll(async () => {
			await owner.caller.secret.create({
				environmentId: prod,
				name: "DB_PASS",
				value: SECRET_VALUE,
			});
			sourceId = (await create(prod, name("secretive"), secretSpec)).id;
		});

		it("clones within the environment where the secrets already exist", async () => {
			const copy = await owner.caller.service.clone({ id: sourceId, name: name("secretive") });
			expect(copy).toMatchObject({ missingSecrets: [], needsSecrets: false });
		});

		it("refuses another environment that lacks the secret and names it", async () => {
			const attempt = owner.caller.service.clone({
				id: sourceId,
				name: name("secretive"),
				targetEnvironmentId: staging,
			});
			await expect(attempt).rejects.toThrow(/DB_PASS/);
			expect(await codeOf(() => attempt)).toBe("CONFLICT");
			expect(
				await h.db.db.select().from(service).where(eq(service.environmentId, staging)),
			).not.toContainEqual(expect.objectContaining({ name: expect.stringMatching(/^secretive-/) }));
		});

		it("creates it without the secret when allowed: no values or secrets are copied", async () => {
			const cloneName = name("secretive");
			const copy = await owner.caller.service.clone({
				id: sourceId,
				name: cloneName,
				targetEnvironmentId: staging,
				allowMissingSecrets: true,
			});
			expect(copy).toMatchObject({ missingSecrets: ["DB_PASS"], needsSecrets: true });
			// Only the reference is in the spec; the target environment still has no secrets.
			const got = await owner.caller.service.get({ id: copy.id });
			expect(got.spec.secretEnv).toEqual([{ name: "DB_PASSWORD", secretName: "DB_PASS" }]);
			expect(await h.db.db.select().from(secret).where(eq(secret.environmentId, staging))).toEqual(
				[],
			);
			const everything = JSON.stringify([
				copy,
				got,
				await h.db.db.select().from(auditLog),
				await owner.caller.service.revision({ id: got.currentRevisionId ?? "" }),
			]);
			expect(everything).not.toContain(SECRET_VALUE);
			// Nothing was deployed.
			expect(
				await h.db.db.select().from(deployment).where(eq(deployment.serviceId, copy.id)),
			).toEqual([]);
		});
	});

	it("places the copy on a usable node when the source's node is revoked", async () => {
		const src = await create(staging, name("nodey"));
		// A service on nodeB anchors the target environment.
		const anchor = await owner.caller.service.create({
			environmentId: prod,
			name: name("anchor"),
			spec: sampleSpec(nodeB) as never,
		});
		expect(anchor.nodeId).toBe(nodeB);
		await h.db.db.update(node).set({ status: "revoked" }).where(eq(node.id, nodeA));
		try {
			const kept = await owner.caller.service.clone({
				id: src.id,
				name: name("nodey"),
				targetEnvironmentId: prod,
			});
			expect(kept.nodeId).toBe(nodeB);
			// An environment with no usable node to fall back on cannot take the copy.
			const empty = await owner.caller.environment.create({
				projectId: (await owner.caller.environment.get({ id: prod })).projectId,
				name: "Empty",
			});
			expect(
				await codeOf(() =>
					owner.caller.service.clone({
						id: src.id,
						name: name("nodey"),
						targetEnvironmentId: empty.id,
					}),
				),
			).toBe("CONFLICT");
		} finally {
			await h.db.db.update(node).set({ status: "online" }).where(eq(node.id, nodeA));
		}
		expect(await owner.caller.service.get({ id: src.id })).toMatchObject({ nodeId: nodeA });
	});

	it("keeps a database descriptor and refuses to clone a preview", async () => {
		const db = await create(prod, name("pg"), {
			source: { type: "image", image: "postgres:16.4" },
			ports: [{ container: 5432, protocol: "tcp" }],
			exposure: "internal",
			database: { engine: "postgres", version: "16", databaseName: "app", username: "app" },
		});
		const copy = await owner.caller.service.clone({ id: db.id, name: name("pg") });
		expect(copy.kind).toBe("database");
		expect((await owner.caller.service.get({ id: copy.id })).spec.database).toEqual({
			engine: "postgres",
			version: "16",
			databaseName: "app",
			username: "app",
		});

		const preview = await create(prod, name("web-pr-7"));
		await h.db.db
			.update(service)
			.set({ previewOfId: db.id, previewNumber: 7 })
			.where(eq(service.id, preview.id));
		expect(
			await codeOf(() => owner.caller.service.clone({ id: preview.id, name: name("p") })),
		).toBe("BAD_REQUEST");
	});

	it("rejects a copy that policy forbids, and audits the attempt", async () => {
		const src = await create(prod, name("replicated"), { replicas: 4 });
		await owner.caller.settings.update({ maxReplicas: 2 });
		try {
			expect(await codeOf(() => owner.caller.service.clone({ id: src.id, name: name("r") }))).toBe(
				"UNPROCESSABLE_CONTENT",
			);
			const trail = await owner.caller.audit.list({ action: "policy.violation", limit: 200 });
			expect(trail.items.some((e) => e.metadata?.attempted === "service.clone")).toBe(true);
		} finally {
			await owner.caller.settings.update({ maxReplicas: null });
		}
	});

	it("never crosses organizations", async () => {
		const mine = await create(prod, name("private"));
		const theirs = await other.caller.service.create({
			environmentId: otherEnv,
			name: name("theirs"),
			spec: sampleSpec(await h.addNode(other.orgId)) as never,
		});
		// Their service cannot be cloned by me, nor mine by them.
		expect(await codeOf(() => owner.caller.service.clone({ id: theirs.id, name: "x-copy" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => other.caller.service.clone({ id: mine.id, name: "x-copy" }))).toBe(
			"NOT_FOUND",
		);
		// Mine cannot be cloned into their environment, and theirs cannot be cloned into mine.
		expect(
			await codeOf(() =>
				owner.caller.service.clone({ id: mine.id, name: "x-copy", targetEnvironmentId: otherEnv }),
			),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				other.caller.service.clone({ id: theirs.id, name: "x-copy", targetEnvironmentId: prod }),
			),
		).toBe("NOT_FOUND");
		expect(
			(await h.db.db.select().from(service).where(eq(service.environmentId, otherEnv))).map(
				(s) => s.name,
			),
		).toEqual([theirs.name]);
	});

	it("needs service:create", async () => {
		const src = await create(prod, name("perm"));
		expect(await codeOf(() => viewer.caller.service.clone({ id: src.id, name: name("v") }))).toBe(
			"FORBIDDEN",
		);
		const reader = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["service:read", "project:read"]),
			"reader",
		);
		expect(await codeOf(() => reader.caller.service.clone({ id: src.id, name: name("v") }))).toBe(
			"FORBIDDEN",
		);
		expect(
			await codeOf(() => developer.caller.service.clone({ id: src.id, name: name("d") })),
		).toBe("OK");
	});
});
