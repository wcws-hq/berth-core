import { auditLog, secret, service } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { listTemplates } from "@wcws/templates";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "./engine-port";
import { settleRollouts } from "./service";
import { RecordingEngine } from "./testing";

describe("template module", () => {
	let h: Harness;
	let engine: RecordingEngine;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;
	let orgId: string;
	let projectId: string;
	let nodeId: string;
	let envCounter = 0;

	const newEnv = async () =>
		(await owner.caller.environment.create({ projectId, name: `Env ${++envCounter}` })).id;
	const servicesIn = (environmentId: string) =>
		h.db.db.select().from(service).where(eq(service.environmentId, environmentId));
	const secretsIn = (environmentId: string) =>
		h.db.db.select().from(secret).where(eq(secret.environmentId, environmentId));

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Templates");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		nodeId = await h.addNode(orgId);
		projectId = (await owner.caller.project.create({ name: "Apps" })).id;
		const otherOrg = await h.createOrg("Elsewhere");
		other = await h.addUser(otherOrg, "owner", "other");
		installHub(new FakeHub());
		engine = new RecordingEngine(h.db.db);
		setDeployEngine(engine);
	});
	afterAll(async () => {
		await settleRollouts();
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});

	describe("catalog", () => {
		it("lists templates from the vendored catalog, sorted by name, with pagination", async () => {
			const total = listTemplates().length;
			const first = await viewer.caller.template.list({ limit: 10 });
			expect(first.items).toHaveLength(10);
			expect(first.nextCursor).not.toBeNull();
			const names = first.items.map((t) => t.name);
			expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
			const seen = new Set(first.items.map((t) => t.id));
			let cursor = first.nextCursor ?? undefined;
			while (cursor) {
				const page = await viewer.caller.template.list({ limit: 10, cursor });
				for (const t of page.items) {
					expect(seen.has(t.id)).toBe(false);
					seen.add(t.id);
				}
				cursor = page.nextCursor ?? undefined;
			}
			expect(seen.size).toBe(total);
			expect(
				await codeOf(() => viewer.caller.template.list({ limit: 10, cursor: "garbage" })),
			).toBe("BAD_REQUEST");
		});

		it("searches by name, id and tag", async () => {
			const byName = await viewer.caller.template.list({ query: "umami" });
			expect(byName.items.map((t) => t.id)).toContain("umami");
			const sample = listTemplates().find((t) => t.tags.length > 0);
			const tag = sample?.tags[0] ?? "";
			const byTag = await viewer.caller.template.list({ tag, limit: 200 });
			expect(byTag.items.length).toBeGreaterThan(0);
			expect(
				byTag.items.every((t) => t.tags.some((x) => x.toLowerCase() === tag.toLowerCase())),
			).toBe(true);
			expect((await viewer.caller.template.list({ query: "zzz-no-such-template" })).items).toEqual(
				[],
			);
		});

		it("describes services, hostname slots, generated secrets and notes without values", async () => {
			const umami = await viewer.caller.template.get({ id: "umami" });
			expect(umami.services.map((s) => s.name)).toEqual(["db", "umami"]);
			expect(umami.services.find((s) => s.name === "umami")).toMatchObject({
				dependsOn: ["db"],
				public: true,
			});
			expect(umami.domainSlots).toEqual([
				expect.objectContaining({ key: "umami:3000", service: "umami", port: 3000 }),
			]);
			expect(umami.generatedSecrets.length).toBeGreaterThan(0);
			expect(umami.notes.some((n) => n.startsWith("Domain for "))).toBe(false);
			expect(await codeOf(() => viewer.caller.template.get({ id: "no-such-template" }))).toBe(
				"NOT_FOUND",
			);
		});
	});

	describe("deploy", () => {
		it("creates every service and secret, deploys in dependency order and returns the notes", async () => {
			const env = await newEnv();
			const before = engine.deploys.length;
			const result = await developer.caller.template.deploy({
				templateId: "umami",
				environmentId: env,
				nodeId,
			});
			expect(result.services.map((s) => s.name)).toEqual(["db", "umami"]);
			expect(result.replayed).toBe(false);
			expect(result.notes.some((n) => n.startsWith("Domain for "))).toBe(true);
			expect(result.secretNames.length).toBeGreaterThan(0);

			// Only the service without dependencies is queued before the response.
			expect(result.deployments.map((d) => [d.name, d.state])).toEqual([
				["db", "queued"],
				["umami", "waiting"],
			]);
			await settleRollouts();
			const order = engine.deploys.slice(before).map((d) => d.serviceId);
			const ids = Object.fromEntries(result.services.map((s) => [s.name, s.id]));
			expect(order).toEqual([ids.db, ids.umami]);
			expect(engine.deploys.at(-1)?.trigger).toMatchObject({ type: "template" });

			const rows = await servicesIn(env);
			expect(rows.map((r) => r.name).sort()).toEqual(["db", "umami"]);
			expect(rows.every((r) => r.currentRevisionId !== null)).toBe(true);
			const stored = (await secretsIn(env)).map((r) => r.name).sort();
			expect(stored).toEqual([...result.secretNames].sort());
			for (const svc of rows) {
				for (const ref of svc.spec.secretEnv) expect(stored).toContain(ref.secretName);
			}
			const trail = await owner.caller.audit.list({ action: "template.deploy" });
			expect(trail.items.some((a) => a.resourceId === "umami")).toBe(true);
		});

		it("never reveals generated secret values anywhere a client or auditor can read", async () => {
			const env = await newEnv();
			const result = await owner.caller.template.deploy({
				templateId: "umami",
				environmentId: env,
				nodeId,
			});
			await settleRollouts();
			const rows = await secretsIn(env);
			expect(rows.length).toBeGreaterThan(0);
			const values = rows.map((r) =>
				h.deps.keyring.decrypt(r.value as never, `secret.value:${r.id}`),
			);
			for (const r of rows) expect(r.value.startsWith("wenv1.")).toBe(true);
			const specs = await servicesIn(env);
			const audits = await h.db.db.select().from(auditLog);
			const everything = JSON.stringify([
				result,
				specs,
				audits,
				await owner.caller.template.get({ id: "umami" }),
			]);
			for (const value of values) {
				expect(value.length).toBeGreaterThan(8);
				expect(everything).not.toContain(value);
			}
		});

		it("applies base domain, explicit hostnames and name prefixes", async () => {
			const env = await newEnv();
			await owner.caller.template.deploy({
				templateId: "umami",
				environmentId: env,
				nodeId,
				baseDomain: "apps.example.com",
				namePrefix: "web",
			});
			const rows = await servicesIn(env);
			expect(rows.map((r) => r.name).sort()).toEqual(["web-db", "web-umami"]);
			expect(
				rows
					.find((r) => r.name === "web-umami")
					?.spec.domains[0]?.host.endsWith(".apps.example.com"),
			).toBe(true);

			const env2 = await newEnv();
			await owner.caller.template.deploy({
				templateId: "umami",
				environmentId: env2,
				nodeId,
				domains: { "umami:3000": "stats.example.org" },
			});
			expect((await servicesIn(env2)).find((r) => r.name === "umami")?.spec.domains[0]?.host).toBe(
				"stats.example.org",
			);

			const env3 = await newEnv();
			expect(
				await codeOf(() =>
					owner.caller.template.deploy({
						templateId: "umami",
						environmentId: env3,
						nodeId,
						domains: { "nope:1": "x.example.org" },
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("uses the organization base domain when none is given", async () => {
			await owner.caller.settings.update({ baseDomain: "org.example.net" } as never);
			try {
				const env = await newEnv();
				await owner.caller.template.deploy({ templateId: "umami", environmentId: env, nodeId });
				expect(
					(await servicesIn(env))
						.find((r) => r.name === "umami")
						?.spec.domains[0]?.host.endsWith(".org.example.net"),
				).toBe(true);
			} finally {
				await owner.caller.settings.update({ baseDomain: null } as never);
			}
		});

		it("is all or nothing: a failure while creating services leaves no secrets, services or audit entries", async () => {
			const env = await newEnv();
			// The last service of the template already exists, so the transaction fails after the earlier work.
			await owner.caller.service.create({
				environmentId: env,
				name: "umami",
				spec: sampleSpec(nodeId),
			});
			const calls = engine.deploys.length;
			const auditsBefore = (
				await owner.caller.audit.list({ action: "template.deploy", limit: 200 })
			).items.length;
			expect(
				await codeOf(() =>
					owner.caller.template.deploy({ templateId: "umami", environmentId: env, nodeId }),
				),
			).toBe("CONFLICT");
			expect((await servicesIn(env)).map((s) => s.name)).toEqual(["umami"]);
			expect(await secretsIn(env)).toHaveLength(0);
			expect(engine.deploys.length).toBe(calls);
			expect(
				(await owner.caller.audit.list({ action: "template.deploy", limit: 200 })).items.length,
			).toBe(auditsBefore);
		});

		it("rolls everything back and audits the attempt when policy rejects a service", async () => {
			await owner.caller.settings.update({
				allowedRegistries: ["registry.internal.example"],
			} as never);
			try {
				const env = await newEnv();
				expect(
					await codeOf(() =>
						owner.caller.template.deploy({ templateId: "umami", environmentId: env, nodeId }),
					),
				).toBe("UNPROCESSABLE_CONTENT");
				expect(await servicesIn(env)).toHaveLength(0);
				expect(await secretsIn(env)).toHaveLength(0);
				const trail = await owner.caller.audit.list({ action: "policy.violation" });
				expect(trail.items.some((a) => a.metadata.attempted === "template.deploy")).toBe(true);
			} finally {
				await owner.caller.settings.update({ allowedRegistries: [] } as never);
			}
		});

		it("deploys dependents only after their dependency succeeded, and records the ones it skipped", async () => {
			const env = await newEnv();
			engine.outcome = (serviceId) => (serviceId === "" ? "succeeded" : "failed");
			try {
				const result = await owner.caller.template.deploy({
					templateId: "umami",
					environmentId: env,
					nodeId,
				});
				await settleRollouts();
				const queued = engine.deploys.filter((d) =>
					result.services.some((s) => s.id === d.serviceId),
				);
				expect(queued.map((d) => d.serviceId)).toEqual([
					result.services.find((s) => s.name === "db")?.id,
				]);
				const trail = await owner.caller.audit.list({ action: "template.deploy", limit: 50 });
				const rollout = trail.items.find((a) => a.metadata.phase === "rollout");
				expect(JSON.stringify(rollout?.metadata)).toContain(
					"Not deployed because db did not come up",
				);
			} finally {
				engine.outcome = () => "succeeded";
			}
		});

		it("reports a deployment that could not be queued without losing the created services", async () => {
			const env = await newEnv();
			engine.rejectDeploy = new AppError("AGENT_OFFLINE", "The node is offline.");
			try {
				const result = await owner.caller.template.deploy({
					templateId: "umami",
					environmentId: env,
					nodeId,
				});
				expect(result.deployments.find((d) => d.name === "db")).toMatchObject({
					state: "failed",
					error: "The node is offline.",
					deploymentId: null,
				});
				await settleRollouts();
				expect(await servicesIn(env)).toHaveLength(2);
			} finally {
				engine.rejectDeploy = null;
			}
		});

		describe("idempotency", () => {
			it("repeating a request with the same key creates nothing new", async () => {
				const env = await newEnv();
				const input = {
					templateId: "umami",
					environmentId: env,
					nodeId,
					idempotencyKey: "deploy-umami-0001",
				};
				const first = await owner.caller.template.deploy(input);
				await settleRollouts();
				const deploys = engine.deploys.length;
				const second = await owner.caller.template.deploy(input);
				expect(second.replayed).toBe(true);
				expect(second.services).toEqual(first.services);
				expect(second.notes).toEqual(first.notes);
				expect(await servicesIn(env)).toHaveLength(2);
				expect(await secretsIn(env)).toHaveLength(first.secretNames.length);
				// Everything was deployed the first time, so the replay queues nothing.
				expect(engine.deploys.length).toBe(deploys);
			});

			it("a replay deploys services the first attempt never got to queue", async () => {
				const env = await newEnv();
				const input = {
					templateId: "umami",
					environmentId: env,
					nodeId,
					idempotencyKey: "deploy-umami-0002",
				};
				engine.rejectDeploy = new AppError("AGENT_OFFLINE", "The node is offline.");
				let first: Awaited<ReturnType<typeof owner.caller.template.deploy>>;
				try {
					first = await owner.caller.template.deploy(input);
					await settleRollouts();
				} finally {
					engine.rejectDeploy = null;
				}
				const before = engine.deploys.length;
				const second = await owner.caller.template.deploy(input);
				await settleRollouts();
				expect(second.replayed).toBe(true);
				expect(second.services).toEqual(first.services);
				expect(await servicesIn(env)).toHaveLength(2);
				expect(engine.deploys.length - before).toBe(2);
			});

			it("concurrent identical requests create one set of services", async () => {
				const env = await newEnv();
				const input = {
					templateId: "umami",
					environmentId: env,
					nodeId,
					idempotencyKey: "deploy-umami-race",
				};
				const results = await Promise.allSettled([
					owner.caller.template.deploy(input),
					owner.caller.template.deploy(input),
					owner.caller.template.deploy(input),
				]);
				await settleRollouts();
				const ok = results.filter((r) => r.status === "fulfilled");
				expect(ok.length).toBeGreaterThanOrEqual(1);
				expect(await servicesIn(env)).toHaveLength(2);
				const ids = new Set(
					ok.flatMap((r) => (r.status === "fulfilled" ? r.value.services.map((s) => s.id) : [])),
				);
				expect(ids.size).toBe(2);
			});

			it("refuses a key that was used for a different request", async () => {
				const env = await newEnv();
				const key = "deploy-umami-0003";
				await owner.caller.template.deploy({
					templateId: "umami",
					environmentId: env,
					nodeId,
					idempotencyKey: key,
				});
				expect(
					await codeOf(() =>
						owner.caller.template.deploy({
							templateId: "umami",
							environmentId: env,
							nodeId,
							namePrefix: "other",
							idempotencyKey: key,
						}),
					),
				).toBe("CONFLICT");
				expect(await servicesIn(env)).toHaveLength(2);
			});

			it("scopes keys to the organization", async () => {
				const key = "deploy-umami-shared";
				const mine = await newEnv();
				await owner.caller.template.deploy({
					templateId: "umami",
					environmentId: mine,
					nodeId,
					idempotencyKey: key,
				});
				const otherProject = await other.caller.project.create({ name: "Theirs" });
				const theirEnv = (
					await other.caller.environment.create({ projectId: otherProject.id, name: "Prod" })
				).id;
				const theirNode = await h.addNode(other.orgId);
				const theirs = await other.caller.template.deploy({
					templateId: "umami",
					environmentId: theirEnv,
					nodeId: theirNode,
					idempotencyKey: key,
				});
				expect(theirs.replayed).toBe(false);
				expect(await servicesIn(theirEnv)).toHaveLength(2);
			});

			it("rejects malformed keys", async () => {
				expect(
					await codeOf(() =>
						owner.caller.template.deploy({
							templateId: "umami",
							environmentId: "x",
							nodeId,
							idempotencyKey: "short",
						}),
					),
				).toBe("BAD_REQUEST");
			});
		});

		it("instantiates every catalog template through the router", async () => {
			const failures: string[] = [];
			let index = 0;
			// The deploy rate limit is per user, so the bulk run rotates through fresh owners.
			let actor = await h.addUser(orgId, "owner", "bulk-0");
			for (const t of listTemplates()) {
				if (index > 0 && index % 10 === 0) actor = await h.addUser(orgId, "owner", `bulk-${index}`);
				const env = await newEnv();
				const detail = await actor.caller.template.get({ id: t.id });
				try {
					const result = await actor.caller.template.deploy({
						templateId: t.id,
						environmentId: env,
						nodeId,
						namePrefix: `t${index++}`,
					});
					const rows = await servicesIn(env);
					if (rows.length !== detail.services.length || rows.length !== result.services.length) {
						failures.push(
							`${t.id}: expected ${detail.services.length} services, got ${rows.length}`,
						);
					}
					const names = new Set((await secretsIn(env)).map((s) => s.name));
					for (const svc of rows) {
						for (const ref of svc.spec.secretEnv) {
							if (!names.has(ref.secretName))
								failures.push(`${t.id}: ${svc.name} references missing secret ${ref.secretName}`);
						}
					}
				} catch (e) {
					failures.push(`${t.id}: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
			await settleRollouts();
			expect(failures).toEqual([]);
		}, 600_000);
	});

	describe("access control", () => {
		it("requires template:deploy plus service:create and secret:create", async () => {
			const env = await newEnv();
			const base = { templateId: "umami", environmentId: env, nodeId };
			expect(await codeOf(() => viewer.caller.template.deploy(base))).toBe("FORBIDDEN");

			const onlyDeploy = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, ["template:deploy", "template:read"]),
				"only-deploy",
			);
			expect(await codeOf(() => onlyDeploy.caller.template.deploy(base))).toBe("FORBIDDEN");
			const noSecrets = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, ["template:deploy", "service:create"]),
				"no-secrets",
			);
			expect(await codeOf(() => noSecrets.caller.template.deploy(base))).toBe("FORBIDDEN");
			expect(await servicesIn(env)).toHaveLength(0);

			const enough = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, [
					"template:deploy",
					"service:create",
					"secret:create",
					"environment:read",
					"node:read",
				]),
				"enough",
			);
			expect(await codeOf(() => enough.caller.template.deploy(base))).toBe("OK");
			await settleRollouts();
		});

		it("only lets members who can read templates browse them", async () => {
			const nothing = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, ["project:read"]),
				"nothing",
			);
			expect(await codeOf(() => nothing.caller.template.list({}))).toBe("FORBIDDEN");
			expect(await codeOf(() => nothing.caller.template.get({ id: "umami" }))).toBe("FORBIDDEN");
		});

		it("isolates organizations", async () => {
			const env = await newEnv();
			expect(
				await codeOf(() =>
					other.caller.template.deploy({ templateId: "umami", environmentId: env, nodeId }),
				),
			).toBe("NOT_FOUND");
			const otherProject = await other.caller.project.create({ name: "Mine" });
			const theirEnv = (
				await other.caller.environment.create({ projectId: otherProject.id, name: "Prod" })
			).id;
			// A node of another organization is refused by the creation path's policy check.
			expect(
				await codeOf(() =>
					other.caller.template.deploy({ templateId: "umami", environmentId: theirEnv, nodeId }),
				),
			).toBe("UNPROCESSABLE_CONTENT");
			expect(await servicesIn(theirEnv)).toHaveLength(0);
			expect(await secretsIn(theirEnv)).toHaveLength(0);
			expect(
				(
					await h.db.db
						.select()
						.from(service)
						.where(inArray(service.environmentId, [env, theirEnv]))
				).length,
			).toBe(0);
		});

		it("answers an unknown template with NOT_FOUND before touching anything", async () => {
			const env = await newEnv();
			expect(
				await codeOf(() =>
					owner.caller.template.deploy({
						templateId: "no-such-template",
						environmentId: env,
						nodeId,
					}),
				),
			).toBe("NOT_FOUND");
		});
	});
});
