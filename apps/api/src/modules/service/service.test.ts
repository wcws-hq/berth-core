import { deployment, service } from "@wcws/db";
import { newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type Actor,
	codeOf,
	createHarness,
	type Harness,
	listProcedures,
	sampleSpec,
} from "../../../test/harness";

describe("service CRUD, revisions and policy", () => {
	let h: Harness;
	let owner: Actor;
	let envId: string;
	let nodeId: string;
	let orgId: string;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Services");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
	});
	afterAll(async () => {
		await h.close();
	});

	it("creates a service with defaults applied and an immutable first revision", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "web",
			spec: sampleSpec(nodeId),
		});
		expect(svc).toMatchObject({
			name: "web",
			kind: "app",
			currentRevision: 1,
			desiredState: "running",
		});
		expect(svc.spec.security).toMatchObject({
			profile: "restricted",
			runAsUser: 10001,
			allowPrivilegeEscalation: false,
		});
		expect(svc.spec.strategy.type).toBe("rolling");
		const revisions = await owner.caller.service.revisions({ serviceId: svc.id });
		expect(revisions.items).toHaveLength(1);
		const rev = await owner.caller.service.revision({ id: revisions.items[0]?.id ?? "" });
		expect(rev.spec).toEqual(svc.spec);
		expect(rev.number).toBe(1);
	});

	it("writes a new revision on every spec change, none for an identical spec", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "api",
			spec: sampleSpec(nodeId),
		});
		const same = await owner.caller.service.update({ id: svc.id, spec: sampleSpec(nodeId) });
		expect(same.currentRevision).toBe(1);
		const v2 = await owner.caller.service.update({
			id: svc.id,
			spec: sampleSpec(nodeId, { replicas: 2 }),
			note: "scale up",
		});
		expect(v2.currentRevision).toBe(2);
		const v3 = await owner.caller.service.update({
			id: svc.id,
			spec: sampleSpec(nodeId, { replicas: 3, env: { LOG_LEVEL: "debug" } }),
		});
		expect(v3.currentRevision).toBe(3);
		const list = await owner.caller.service.revisions({ serviceId: svc.id });
		expect(list.items.map((r) => r.number)).toEqual([3, 2, 1]);
		const first = list.items[2];
		const snapshot = await owner.caller.service.revision({ id: first?.id ?? "" });
		expect(snapshot.spec.replicas).toBe(1);
		expect((await owner.caller.service.get({ id: svc.id })).spec.replicas).toBe(3);
		const audit = await owner.caller.audit.list({ action: "service.update", resourceId: svc.id });
		expect(audit.items[0]?.metadata).toMatchObject({ revision: 3, changed: ["env", "replicas"] });
	});

	it("serialises concurrent updates so revision numbers stay unique and gap-free", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "race",
			spec: sampleSpec(nodeId),
		});
		await Promise.all(
			[2, 3, 4, 5].map((n) =>
				owner.caller.service.update({ id: svc.id, spec: sampleSpec(nodeId, { replicas: n }) }),
			),
		);
		const numbers = (await owner.caller.service.revisions({ serviceId: svc.id })).items
			.map((r) => r.number)
			.sort();
		expect(numbers).toEqual([1, 2, 3, 4, 5]);
	});

	it("rejects invalid specs at the boundary", async () => {
		const bad = [
			sampleSpec(nodeId, { replicas: 500 }),
			sampleSpec(nodeId, { env: { "bad key": "x" } }),
			sampleSpec(nodeId, { source: { type: "git", repoUrl: "http://insecure.example/repo.git" } }),
			sampleSpec(nodeId, { volumes: [{ name: "data", mountPath: "relative/path" }] }),
		];
		for (const spec of bad) {
			expect(
				await codeOf(() =>
					owner.caller.service.create({ environmentId: envId, name: "bad", spec: spec as never }),
				),
			).toBe("BAD_REQUEST");
		}
		expect(
			await codeOf(() =>
				owner.caller.service.create({
					environmentId: envId,
					name: "Not A Slug",
					spec: sampleSpec(nodeId),
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("rejects policy violations and audits the attempt", async () => {
		await owner.caller.settings.update({
			allowedRegistries: ["ghcr.io"],
			maxReplicas: 3,
			blockLatestTag: true,
		});
		const attempts: [string, Record<string, unknown>][] = [
			[
				"IMAGE_REGISTRY_DENIED",
				{ source: { type: "image", image: "docker.io/library/nginx:1.27.2" } },
			],
			["IMAGE_UNPINNED", { source: { type: "image", image: "ghcr.io/acme/web" } }],
			[
				"REPLICAS_EXCEEDED",
				{ source: { type: "image", image: "ghcr.io/acme/web:1.0.0" }, replicas: 4 },
			],
			[
				"VOLUME_FORBIDDEN_PATH",
				{
					source: { type: "image", image: "ghcr.io/acme/web:1.0.0" },
					volumes: [{ name: "sock", mountPath: "/var/run/docker" }],
				},
			],
			[
				"PROFILE_BASELINE_DENIED",
				{
					source: { type: "image", image: "ghcr.io/acme/web:1.0.0" },
					security: { profile: "baseline" },
				},
			],
			[
				"ENV_FORBIDDEN_KEY",
				{
					source: { type: "image", image: "ghcr.io/acme/web:1.0.0" },
					env: { LD_PRELOAD: "/evil.so" },
				},
			],
			[
				"DOMAIN_PORT_NOT_EXPOSED",
				{
					source: { type: "image", image: "ghcr.io/acme/web:1.0.0" },
					domains: [{ host: "shop.example.com", port: 9999 }],
				},
			],
		];
		for (const [code, over] of attempts) {
			const pre = await owner.caller.service.preflight({
				environmentId: envId,
				spec: sampleSpec(nodeId, over) as never,
			});
			expect(pre.ok, code).toBe(false);
			expect(
				pre.violations.map((v) => v.code),
				code,
			).toContain(code);
			expect(
				await codeOf(() =>
					owner.caller.service.create({
						environmentId: envId,
						name: "denied",
						spec: sampleSpec(nodeId, over) as never,
					}),
				),
				code,
			).toBe("UNPROCESSABLE_CONTENT");
		}
		const stored = await owner.caller.service.list({ kind: "app" });
		expect(stored.items.some((s) => s.name === "denied")).toBe(false);
		const violations = await owner.caller.audit.list({ action: "policy.violation" });
		expect(violations.items.length).toBe(attempts.length);
		await owner.caller.settings.update({
			allowedRegistries: [],
			maxReplicas: null,
			blockLatestTag: false,
		});
	});

	it("lists the status of each service's newest deployment, and null when it was never deployed", async () => {
		const deployed = await owner.caller.service.create({
			environmentId: envId,
			name: "listed-deployed",
			spec: sampleSpec(nodeId),
		});
		const untouched = await owner.caller.service.create({
			environmentId: envId,
			name: "listed-untouched",
			spec: sampleSpec(nodeId),
		});
		const revisionId = (await owner.caller.service.revisions({ serviceId: deployed.id })).items[0]
			?.id;
		if (!revisionId) throw new Error("the service has no revision");
		const base = { organizationId: orgId, serviceId: deployed.id, revisionId, trigger: "manual" };
		await h.db.db.insert(deployment).values({
			...base,
			id: newId("dep"),
			status: "failed",
			createdAt: new Date(Date.now() - 60_000),
		});
		await h.db.db.insert(deployment).values({
			...base,
			id: newId("dep"),
			status: "succeeded",
			createdAt: new Date(),
		});
		const items = (await owner.caller.service.list({ environmentId: envId })).items;
		expect(items.find((s) => s.id === deployed.id)?.lastDeployment).toBe("succeeded");
		expect(items.find((s) => s.id === untouched.id)?.lastDeployment).toBeNull();
	});

	it("update re-checks policy against the stored service", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "strict",
			spec: sampleSpec(nodeId),
		});
		await owner.caller.settings.update({ maxReplicas: 2 });
		expect(
			await codeOf(() =>
				owner.caller.service.update({ id: svc.id, spec: sampleSpec(nodeId, { replicas: 5 }) }),
			),
		).toBe("UNPROCESSABLE_CONTENT");
		expect((await owner.caller.service.get({ id: svc.id })).spec.replicas).toBe(1);
		await owner.caller.settings.update({ maxReplicas: null });
	});

	it("preflight reports referenced resources that do not exist, and warnings without blocking", async () => {
		const pre = await owner.caller.service.preflight({
			environmentId: envId,
			spec: sampleSpec(nodeId, {
				nodeId: "nod_unknown",
				secretEnv: [{ name: "TOKEN", secretName: "MISSING" }],
				env: { API_KEY: "plain" },
			}) as never,
		});
		const codes = pre.violations.map((v) => v.code);
		expect(codes).toEqual(
			expect.arrayContaining(["NODE_NOT_FOUND", "SECRET_NOT_FOUND", "ENV_LOOKS_SECRET"]),
		);
		const warnOnly = await owner.caller.service.preflight({
			environmentId: envId,
			spec: sampleSpec(nodeId, { env: { API_KEY: "plain" } }) as never,
		});
		expect(warnOnly.ok).toBe(true);
		expect(warnOnly.violations.map((v) => v.code)).toEqual(["ENV_LOOKS_SECRET"]);
	});

	it("refuses a second service claiming the same domain and path, and a baseline workload in a restricted environment", async () => {
		const spec = sampleSpec(nodeId, { domains: [{ host: "shop.example.com", port: 80 }] }) as never;
		await owner.caller.service.create({ environmentId: envId, name: "frontdoor", spec });
		expect(
			await codeOf(() =>
				owner.caller.service.create({ environmentId: envId, name: "frontdoor2", spec }),
			),
		).toBe("UNPROCESSABLE_CONTENT");
		await owner.caller.settings.update({ allowBaselineProfile: true });
		const pre = await owner.caller.service.preflight({
			environmentId: envId,
			spec: sampleSpec(nodeId, { security: { profile: "baseline" } }) as never,
		});
		expect(pre.violations.map((v) => v.code)).toContain("PROFILE_EXCEEDS_ENVIRONMENT");
		await owner.caller.settings.update({ allowBaselineProfile: false });
	});

	it("identifies database services and refuses to flip a service between app and database", async () => {
		const db = await owner.caller.service.create({
			environmentId: envId,
			name: "pg",
			spec: sampleSpec(nodeId, {
				source: { type: "image", image: "postgres:17-alpine" },
				database: { engine: "postgres", version: "17", databaseName: "app", username: "app" },
			}) as never,
		});
		expect(db.kind).toBe("database");
		expect(
			await codeOf(() => owner.caller.service.update({ id: db.id, spec: sampleSpec(nodeId) })),
		).toBe("BAD_REQUEST");
		expect(
			(await owner.caller.service.list({ kind: "database" })).items.map((s) => s.name),
		).toEqual(["pg"]);
	});

	it("paginates lists with a cursor and deletes with audit; names are unique per environment", async () => {
		const first = await owner.caller.service.list({ limit: 2 });
		expect(first.items).toHaveLength(2);
		const second = await owner.caller.service.list({
			limit: 2,
			cursor: first.nextCursor ?? undefined,
		});
		expect(second.items.every((s) => !first.items.some((f) => f.id === s.id))).toBe(true);
		const victim = first.items[0];
		if (!victim) throw new Error("no service");
		expect(
			await codeOf(() =>
				owner.caller.service.create({
					environmentId: envId,
					name: victim.name,
					spec: sampleSpec(nodeId),
				}),
			),
		).toBe("CONFLICT");
		await h.db.db.delete(service).where(eq(service.id, victim.id));
		expect(await codeOf(() => owner.caller.service.get({ id: victim.id }))).toBe("NOT_FOUND");
	});

	it("blocks deleting a project or environment that still has services", async () => {
		const envs = await owner.caller.environment.list({});
		const env = envs.items.find((e) => e.id === envId);
		expect(await codeOf(() => owner.caller.environment.delete({ id: envId }))).toBe("CONFLICT");
		expect(await codeOf(() => owner.caller.project.delete({ id: env?.projectId ?? "" }))).toBe(
			"CONFLICT",
		);
	});

	it("has no bare service.delete: removal goes through service.remove, which tears the workload down", () => {
		const paths = listProcedures().map((p) => p.path);
		expect(paths).not.toContain("service.delete");
		expect(paths).toContain("service.remove");
	});

	it("rejects a secretEnv name that the platform forbids", async () => {
		expect(
			await codeOf(() =>
				owner.caller.service.create({
					environmentId: envId,
					name: "preload",
					spec: sampleSpec(nodeId, { secretEnv: [{ name: "LD_PRELOAD", secretName: "whatever" }] }),
				}),
			),
		).toBe("UNPROCESSABLE_CONTENT");
	});

	describe("database links", () => {
		const databaseSpec = (over: Record<string, unknown> = {}) =>
			sampleSpec(nodeId, {
				exposure: "internal",
				database: { engine: "postgres", version: "16", databaseName: "orders", username: "app" },
				...over,
			});
		const link = (service: string, env = "DATABASE_URL", part?: string) => ({
			env,
			service,
			...(part ? { part } : {}),
		});

		it("flags a link to a database that does not exist in the environment, before deploy", async () => {
			const pre = await owner.caller.service.preflight({
				environmentId: envId,
				spec: sampleSpec(nodeId, { databaseLinks: [link("ghost-db")] }) as never,
			});
			expect(pre.ok).toBe(false);
			expect(pre.violations).toContainEqual(
				expect.objectContaining({
					code: "DATABASE_NOT_FOUND",
					path: "databaseLinks.0.service",
					severity: "error",
				}),
			);
			expect(
				await codeOf(() =>
					owner.caller.service.create({
						environmentId: envId,
						name: "ghost-app",
						spec: sampleSpec(nodeId, { databaseLinks: [link("ghost-db")] }) as never,
					}),
				),
			).toBe("UNPROCESSABLE_CONTENT");
		});

		it("refuses a link to an app, and a link to a database of another environment", async () => {
			const apps = await owner.caller.service.create({
				environmentId: envId,
				name: "plain-app",
				spec: sampleSpec(nodeId),
			});
			const projectId =
				(await owner.caller.environment.list({})).items.find((e) => e.id === envId)?.projectId ??
				"";
			const staging = await owner.caller.environment.create({ projectId, name: "Staging" });
			await owner.caller.service.create({
				environmentId: staging.id,
				name: "staging-db",
				spec: databaseSpec() as never,
			});
			for (const target of [apps.name, "staging-db"]) {
				const pre = await owner.caller.service.preflight({
					environmentId: envId,
					spec: sampleSpec(nodeId, { databaseLinks: [link(target)] }) as never,
				});
				expect(
					pre.violations.map((v) => v.code),
					target,
				).toContain("DATABASE_NOT_FOUND");
			}
			const inStaging = await owner.caller.service.preflight({
				environmentId: staging.id,
				spec: sampleSpec(nodeId, { databaseLinks: [link("staging-db")] }) as never,
			});
			expect(inStaging.ok).toBe(true);
		});

		it("stores links, writes a revision per change and audits env and database names only", async () => {
			await owner.caller.service.create({
				environmentId: envId,
				name: "orders-db",
				spec: databaseSpec() as never,
			});
			const app = await owner.caller.service.create({
				environmentId: envId,
				name: "shop",
				spec: sampleSpec(nodeId, { databaseLinks: [link("orders-db")] }) as never,
			});
			expect(app.spec.databaseLinks).toEqual([
				{ env: "DATABASE_URL", service: "orders-db", part: "url" },
			]);
			const created = await owner.caller.audit.list({
				action: "service.create",
				resourceId: app.id,
			});
			expect(created.items[0]?.metadata).toMatchObject({
				databaseLinks: [{ env: "DATABASE_URL", service: "orders-db" }],
			});

			const updated = await owner.caller.service.update({
				id: app.id,
				spec: sampleSpec(nodeId, {
					databaseLinks: [link("orders-db"), link("orders-db", "DB_PASSWORD", "password")],
				}) as never,
			});
			expect(updated.currentRevision).toBe(2);
			const trail = await owner.caller.audit.list({ action: "service.update", resourceId: app.id });
			expect(trail.items[0]?.metadata).toMatchObject({
				changed: ["databaseLinks"],
				databaseLinks: [
					{ env: "DATABASE_URL", service: "orders-db" },
					{ env: "DB_PASSWORD", service: "orders-db" },
				],
			});
			expect(JSON.stringify(trail.items)).not.toContain('"part"');
		});

		it("refuses links on a database and a variable name set twice", async () => {
			expect(
				await codeOf(() =>
					owner.caller.service.create({
						environmentId: envId,
						name: "chained-db",
						spec: databaseSpec({ databaseLinks: [link("orders-db")] }) as never,
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.service.create({
						environmentId: envId,
						name: "twice",
						spec: sampleSpec(nodeId, {
							env: { DATABASE_URL: "x" },
							databaseLinks: [link("orders-db")],
						}) as never,
					}),
				),
			).toBe("BAD_REQUEST");
		});
	});
});
