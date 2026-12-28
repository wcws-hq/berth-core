import { auditLog, composeStack, secret, service, serviceRevision } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { type OutboundFetch, type SafeRequest, setOutboundFetch } from "../../safe-fetch";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { settleRollouts } from "../template/service";
import { RecordingEngine } from "../template/testing";

const PASSWORD_VALUE = "hunter2-very-secret";

const STACK = `
services:
  web:
    image: nginx:1.27.2
    ports: ["80"]
    environment:
      DB_HOST: db
      DB_PASSWORD: \${DB_PASSWORD}
      GREETING: "hello \${NAME:-world}"
    depends_on: [db]
  db:
    image: postgres:16.4
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes: ["pgdata:/var/lib/postgresql/data"]
volumes:
  pgdata: {}
`;
const ENV = `DB_PASSWORD=${PASSWORD_VALUE}\nNAME=acme`;

const BUILD_STACK = `
services:
  app:
    build:
      context: ./api
      dockerfile: Dockerfile
      target: prod
    ports: ["3000"]
  cache:
    image: redis:7.2
`;

/** Stand-in for the provider API: serves files by path and records the requests. */
function fakeRepo(files: Record<string, string>) {
	const requests: Array<{ url: string; authorization: string | undefined }> = [];
	const fetcher: OutboundFetch = async (req: SafeRequest) => {
		const headers = Object.fromEntries(
			Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
		);
		requests.push({ url: req.url.toString(), authorization: headers.authorization });
		const json = (status: number, body: unknown) => ({
			status,
			headers: {},
			body: JSON.stringify(body),
		});
		if (req.url.pathname.endsWith("/user")) return json(200, { login: "octo" });
		const match = /\/repos\/acme\/shop\/contents\/(.+)$/.exec(req.url.pathname);
		const body = match ? files[decodeURIComponent(match[1] ?? "")] : undefined;
		return body === undefined
			? json(404, { message: "Not Found" })
			: { status: 200, headers: {}, body };
	};
	return { fetcher, requests, files };
}

describe("compose stacks", () => {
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
	let repo: ReturnType<typeof fakeRepo>;
	let providerId: string;

	const newEnv = async () =>
		(await owner.caller.environment.create({ projectId, name: `Env ${++envCounter}` })).id;
	const servicesOf = (stackId: string) =>
		h.db.db.select().from(service).where(eq(service.stackId, stackId)).orderBy(service.createdAt);
	const secretsIn = (environmentId: string) =>
		h.db.db.select().from(secret).where(eq(secret.environmentId, environmentId));
	const stacksIn = (environmentId: string) =>
		h.db.db.select().from(composeStack).where(eq(composeStack.environmentId, environmentId));
	const revisionsOf = (serviceId: string) =>
		h.db.db.select().from(serviceRevision).where(eq(serviceRevision.serviceId, serviceId));
	const paste = (yaml: string) => ({ kind: "paste" as const, yaml });
	const create = (env: string, over: Record<string, unknown> = {}) =>
		owner.caller.compose.create({
			environmentId: env,
			name: "Shop",
			nodeId,
			source: paste(STACK),
			envText: ENV,
			...over,
		} as never);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Stacks");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		nodeId = await h.addNode(orgId);
		projectId = (await owner.caller.project.create({ name: "Apps" })).id;
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		installHub(new FakeHub());
		engine = new RecordingEngine(h.db.db);
		setDeployEngine(engine);
		repo = fakeRepo({
			"docker-compose.yml": STACK,
			"deploy/compose.yml": BUILD_STACK,
		});
		setOutboundFetch(repo.fetcher);
		providerId = (
			await owner.caller.gitProvider.create({ name: "gh", kind: "github", token: "ghp_token" })
		).id;
	});
	afterAll(async () => {
		await settleRollouts();
		setOutboundFetch(null);
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	afterEach(async () => {
		await settleRollouts();
		engine.rejectDeploy = null;
		engine.rejectTeardown = null;
		engine.outcome = () => "succeeded";
	});

	describe("preview", () => {
		it("lists services in dependency order, variables, volumes, ports and secret names without values", async () => {
			const env = await newEnv();
			const preview = await owner.caller.compose.preview({
				environmentId: env,
				name: "Shop",
				nodeId,
				source: paste(STACK),
				envText: ENV,
			});
			expect(preview.ok).toBe(true);
			expect(preview.dependencyOrder).toEqual(["shop-db", "shop-web"]);
			expect(preview.slug).toBe("shop");
			expect(preview.services[1]).toMatchObject({
				name: "shop-web",
				composeName: "web",
				dependsOn: ["shop-db"],
			});
			expect(preview.services[0]?.spec.volumes.map((v) => v.name)).toEqual(["pgdata"]);
			expect(preview.services[1]?.spec.ports).toEqual([{ container: 80, protocol: "tcp" }]);
			expect(preview.envRefs.map((r) => [r.name, r.defined, r.secret])).toEqual([
				["DB_PASSWORD", true, true],
				["NAME", true, false],
			]);
			expect(preview.secretNames).toEqual(["apps-shop-DB_PASSWORD"]);
			expect(JSON.stringify(preview)).not.toContain(PASSWORD_VALUE);
			expect(await stacksIn(env)).toHaveLength(0);
			expect(await secretsIn(env)).toHaveLength(0);
		});

		it("reports every blocked construct instead of throwing", async () => {
			const env = await newEnv();
			const preview = await owner.caller.compose.preview({
				environmentId: env,
				name: "Bad",
				nodeId,
				source: paste(
					"services:\n  a:\n    image: x\n    privileged: true\n    network_mode: host\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n  b:\n    image: y\n    volumes: ['./data:/data']\n    container_name: fixed\n",
				),
			});
			expect(preview.ok).toBe(false);
			const errors = preview.issues.filter((i) => i.severity === "error").map((i) => i.construct);
			expect(errors).toEqual(
				expect.arrayContaining(["a.privileged", "a.network_mode", "a.volumes", "b.volumes"]),
			);
			expect(preview.issues.find((i) => i.severity === "warning")?.construct).toBe(
				"b.container_name",
			);
		});

		it("reads a git source through the provider token and maps builds to the same repository", async () => {
			const env = await newEnv();
			repo.requests.length = 0;
			const preview = await owner.caller.compose.preview({
				environmentId: env,
				name: "Built",
				nodeId,
				source: {
					kind: "git",
					gitProviderId: providerId,
					repoUrl: "https://github.com/acme/shop.git",
					ref: "main",
					composePath: "deploy/compose.yml",
				},
			});
			expect(repo.requests).toHaveLength(1);
			expect(repo.requests[0]).toMatchObject({
				url: "https://api.github.com/repos/acme/shop/contents/deploy/compose.yml?ref=main",
				authorization: "Bearer ghp_token",
			});
			expect(preview.ok).toBe(true);
			const app = preview.services.find((s) => s.composeName === "app");
			expect(app?.built).toBe(true);
			expect(app?.spec.source).toEqual({
				type: "git",
				repoUrl: "https://github.com/acme/shop.git",
				ref: "main",
				gitProviderId: providerId,
				rootDir: "deploy/api",
				build: { type: "dockerfile", dockerfilePath: "Dockerfile", target: "prod", args: {} },
			});
			expect(preview.services.find((s) => s.composeName === "cache")?.built).toBe(false);
		});

		it("refuses to send the provider token to another host", async () => {
			const env = await newEnv();
			repo.requests.length = 0;
			expect(
				await codeOf(() =>
					owner.caller.compose.preview({
						environmentId: env,
						name: "Evil",
						nodeId,
						source: {
							kind: "git",
							gitProviderId: providerId,
							repoUrl: "https://evil.example.com/acme/shop.git",
							ref: "main",
						},
					}),
				),
			).toBe("UNPROCESSABLE_CONTENT");
			expect(repo.requests).toHaveLength(0);
		});

		it("reports a missing file, rejects traversal and rejects a foreign provider", async () => {
			const env = await newEnv();
			const git = (over: Record<string, unknown>) => ({
				kind: "git" as const,
				gitProviderId: providerId,
				repoUrl: "https://github.com/acme/shop.git",
				...over,
			});
			const call = (source: ReturnType<typeof git>) =>
				codeOf(() =>
					owner.caller.compose.preview({ environmentId: env, name: "X", nodeId, source }),
				);
			expect(await call(git({ composePath: "nope.yml" }))).toBe("NOT_FOUND");
			expect(await call(git({ composePath: "../etc/passwd" }))).toBe("BAD_REQUEST");
			expect(await call(git({ composePath: "/abs.yml" }))).toBe("BAD_REQUEST");
			expect(await call(git({ ref: "main..evil" }))).toBe("BAD_REQUEST");
			expect(await call(git({ ref: "--upload-pack=x" }))).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					other.caller.compose.preview({
						environmentId: env,
						name: "X",
						nodeId,
						source: git({}),
					}),
				),
			).toBe("NOT_FOUND");
		});

		it("rejects oversized input at the boundary", async () => {
			const env = await newEnv();
			expect(
				await codeOf(() =>
					owner.caller.compose.preview({
						environmentId: env,
						name: "Big",
						nodeId,
						source: paste(`services:\n  a:\n    image: x\n# ${"x".repeat(300_000)}`),
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.compose.preview({
						environmentId: env,
						name: "Big",
						nodeId,
						source: paste(STACK),
						envText: "A=".padEnd(70_000, "x"),
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("flags names that are already taken in the environment", async () => {
			const env = await newEnv();
			await create(env);
			const again = await owner.caller.compose.preview({
				environmentId: env,
				name: "Shop",
				nodeId,
				source: paste(STACK),
				envText: ENV,
			});
			expect(again.slugTaken).toBe(true);
			expect(again.nameConflicts.sort()).toEqual(["shop-db", "shop-web"]);
		});
	});

	describe("create", () => {
		it("creates the stack, secret and every service, then deploys in dependency order", async () => {
			const env = await newEnv();
			const before = engine.deploys.length;
			const result = await developer.caller.compose.create({
				environmentId: env,
				name: "Shop",
				nodeId,
				source: paste(STACK),
				envText: ENV,
			});
			expect(result.services.map((s) => s.name)).toEqual(["shop-db", "shop-web"]);
			expect(result.secretNames).toEqual(["apps-shop-DB_PASSWORD"]);
			expect(result.deployments.map((d) => [d.name, d.state])).toEqual([
				["shop-db", "queued"],
				["shop-web", "waiting"],
			]);
			await settleRollouts();
			const ids = Object.fromEntries(result.services.map((s) => [s.name, s.id]));
			expect(engine.deploys.slice(before).map((d) => d.serviceId)).toEqual([
				ids["shop-db"],
				ids["shop-web"],
			]);
			expect(engine.deploys.at(-1)?.trigger).toMatchObject({ type: "manual" });

			const rows = await servicesOf(result.id);
			expect(rows.map((r) => r.name)).toEqual(["shop-db", "shop-web"]);
			expect(rows.every((r) => r.currentRevisionId !== null && r.environmentId === env)).toBe(true);
			const web = rows.find((r) => r.name === "shop-web");
			expect(web?.spec.env.DB_HOST).toBe("shop-db");
			expect(web?.spec.secretEnv).toEqual([
				{ name: "DB_PASSWORD", secretName: "apps-shop-DB_PASSWORD" },
			]);
			expect(JSON.stringify(rows.map((r) => r.spec))).not.toContain(PASSWORD_VALUE);

			const secrets = await secretsIn(env);
			expect(secrets.map((s) => s.name)).toEqual(["apps-shop-DB_PASSWORD"]);
			expect(secrets[0]?.value.startsWith("wenv1.")).toBe(true);
			expect(secrets[0]?.value).not.toContain(PASSWORD_VALUE);
			const [stack] = await stacksIn(env);
			expect(stack?.envText.startsWith("wenv1.")).toBe(true);
			expect(stack?.envText).not.toContain(PASSWORD_VALUE);
			expect(stack?.managedSecrets).toEqual(["apps-shop-DB_PASSWORD"]);
		});

		it("audits the creation without secret values", async () => {
			const env = await newEnv();
			const result = await create(env);
			const trail = await owner.caller.audit.list({ action: "compose.create", limit: 50 });
			const entry = trail.items.find((a) => a.resourceId === result.id);
			expect(entry?.metadata).toMatchObject({
				environmentId: env,
				sourceKind: "paste",
				services: ["shop-db", "shop-web"],
				secretCount: 1,
			});
			const all = await h.db.db.select().from(auditLog);
			expect(JSON.stringify(all)).not.toContain(PASSWORD_VALUE);
		});

		it("can create without deploying", async () => {
			const env = await newEnv();
			const before = engine.deploys.length;
			const result = await create(env, { deploy: false });
			expect(result.deployments).toEqual([]);
			expect(engine.deploys.length).toBe(before);
		});

		it("refuses a file with blocked constructs and writes nothing", async () => {
			const env = await newEnv();
			const auditsBefore = (await h.db.db.select().from(auditLog)).length;
			expect(
				await codeOf(() =>
					create(env, {
						source: paste("services:\n  a:\n    image: x\n    privileged: true\n"),
					}),
				),
			).toBe("BAD_REQUEST");
			expect(await stacksIn(env)).toHaveLength(0);
			expect(await secretsIn(env)).toHaveLength(0);
			expect((await h.db.db.select().from(auditLog)).length).toBe(auditsBefore);
		});

		it("rolls everything back and audits the attempt when policy rejects one service", async () => {
			await owner.caller.settings.update({
				allowedRegistries: ["registry.internal.example"],
			} as never);
			try {
				const env = await newEnv();
				expect(
					await codeOf(() =>
						create(env, {
							source: paste(
								"services:\n  first:\n    image: registry.internal.example/app:1\n  second:\n    image: nginx:1.27\n",
							),
						}),
					),
				).toBe("UNPROCESSABLE_CONTENT");
				expect(await stacksIn(env)).toHaveLength(0);
				expect(await secretsIn(env)).toHaveLength(0);
				const trail = await owner.caller.audit.list({ action: "policy.violation" });
				expect(trail.items.some((a) => a.metadata.attempted === "compose.create")).toBe(true);
				const leftovers = await h.db.db
					.select()
					.from(service)
					.where(and(eq(service.environmentId, env)));
				expect(leftovers).toHaveLength(0);
			} finally {
				await owner.caller.settings.update({ allowedRegistries: [] } as never);
			}
		});

		it("refuses duplicates: stack name, service names, an unmanaged secret", async () => {
			const env = await newEnv();
			await create(env);
			expect(await codeOf(() => create(env))).toBe("CONFLICT");

			const env2 = await newEnv();
			await owner.caller.secret.create({
				environmentId: env2,
				name: "apps-shop-DB_PASSWORD",
				value: "someone-elses",
			});
			expect(await codeOf(() => create(env2))).toBe("CONFLICT");
			expect(await stacksIn(env2)).toHaveLength(0);
			expect((await secretsIn(env2)).map((s) => s.name)).toEqual(["apps-shop-DB_PASSWORD"]);

			const env3 = await newEnv();
			await owner.caller.service.create({
				environmentId: env3,
				name: "shop-web",
				spec: { source: { type: "image", image: "nginx:1.27" }, nodeId },
			} as never);
			expect(await codeOf(() => create(env3))).toBe("CONFLICT");
			expect(await stacksIn(env3)).toHaveLength(0);
		});

		it("keeps the compose names without a prefix when asked", async () => {
			const env = await newEnv();
			const result = await create(env, { namePrefix: null, deploy: false });
			expect(result.services.map((s) => s.name)).toEqual(["db", "web"]);
		});

		it("rejects an unknown node and leaves nothing behind", async () => {
			const env = await newEnv();
			expect(await codeOf(() => create(env, { nodeId: "nod_missing" }))).toBe("NOT_FOUND");
			expect(await stacksIn(env)).toHaveLength(0);
		});

		it("rejects a node of another organization", async () => {
			const env = await newEnv();
			const foreign = await h.addNode(other.orgId);
			expect(await codeOf(() => create(env, { nodeId: foreign }))).toBe("NOT_FOUND");
		});

		it("creates a build service from a git source and stores no credentials", async () => {
			const env = await newEnv();
			const result = await owner.caller.compose.create({
				environmentId: env,
				name: "Built",
				nodeId,
				source: {
					kind: "git",
					gitProviderId: providerId,
					repoUrl: "https://github.com/acme/shop.git",
					ref: "main",
					composePath: "deploy/compose.yml",
				},
				deploy: false,
			});
			const rows = await servicesOf(result.id);
			const app = rows.find((r) => r.name === "built-app");
			expect(app?.spec.source).toMatchObject({ type: "git", rootDir: "deploy/api" });
			expect(rows.find((r) => r.name === "built-cache")?.spec.source).toMatchObject({
				type: "image",
			});
			const [stack] = await stacksIn(env);
			expect(stack?.git).toEqual({
				gitProviderId: providerId,
				repoUrl: "https://github.com/acme/shop.git",
				ref: "main",
				composePath: "deploy/compose.yml",
			});
			expect(JSON.stringify(stack)).not.toContain("ghp_token");
		});
	});

	describe("read", () => {
		it("masks credentials in the environment and reports service status", async () => {
			const env = await newEnv();
			const created = await create(env);
			await settleRollouts();
			const stack = await viewer.caller.compose.get({ id: created.id });
			expect(stack.envText).toBe("DB_PASSWORD=********\nNAME=acme");
			expect(JSON.stringify(stack)).not.toContain(PASSWORD_VALUE);
			expect(stack.services.map((s) => [s.name, s.latestDeployment?.status])).toEqual([
				["shop-db", "succeeded"],
				["shop-web", "succeeded"],
			]);
			expect(stack.yaml).toBe(STACK);
			const list = await viewer.caller.compose.list({ environmentId: env });
			expect(list.items).toEqual([
				expect.objectContaining({ id: created.id, serviceCount: 2, sourceKind: "paste" }),
			]);
		});

		it("does not show stacks to another organization", async () => {
			const env = await newEnv();
			const created = await create(env);
			expect(await codeOf(() => other.caller.compose.get({ id: created.id }))).toBe("NOT_FOUND");
			expect((await other.caller.compose.list({ environmentId: env })).items).toEqual([]);
			expect(
				await codeOf(() =>
					other.caller.compose.redeploy({ id: created.id, prune: false, deploy: false }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.compose.delete({ id: created.id }))).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.compose.diff({ id: created.id }))).toBe("NOT_FOUND");
		});
	});

	describe("redeploy", () => {
		const CHANGED = `
services:
  web:
    image: nginx:1.27.3
    ports: ["80"]
    environment:
      DB_HOST: db
      DB_PASSWORD: \${DB_PASSWORD}
      GREETING: "hello \${NAME:-world}"

  cache:
    image: redis:7.2
`;

		it("diffs against the services the stack owns", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const diff = await owner.caller.compose.diff({
				id: created.id,
				source: { yaml: CHANGED },
			});
			expect(diff.ok).toBe(true);
			expect(Object.fromEntries(diff.changes.map((c) => [c.name, c.kind]))).toEqual({
				"shop-web": "update",
				"shop-cache": "create",
				"shop-db": "remove",
			});
			expect(diff.changes.find((c) => c.name === "shop-web")?.changedKeys).toEqual([
				"env",
				"source",
			]);
			expect(diff.previousYaml).toBe(STACK);
			expect(diff.yaml).toBe(CHANGED);
			// A diff writes nothing.
			expect(await servicesOf(created.id)).toHaveLength(2);
			expect((await stacksIn(env))[0]?.yaml).toBe(STACK);
		});

		it("updates changed specs as new revisions, creates new services and leaves removed ones running", async () => {
			const env = await newEnv();
			const created = await create(env);
			await settleRollouts();
			const [db, web] = await servicesOf(created.id);
			engine.deploys.length = 0;

			const result = await owner.caller.compose.redeploy({
				id: created.id,
				source: { yaml: CHANGED },
				prune: false,
				deploy: true,
			});
			await settleRollouts();
			expect(Object.fromEntries(result.changes.map((c) => [c.name, c.kind]))).toEqual({
				"shop-web": "update",
				"shop-cache": "create",
				"shop-db": "remove",
			});
			expect(result.removedFromFile).toEqual(["shop-db"]);
			expect(result.pruned).toEqual([]);

			const rows = await servicesOf(created.id);
			expect(rows.map((r) => r.name).sort()).toEqual(["shop-cache", "shop-db", "shop-web"]);
			const updated = rows.find((r) => r.id === web?.id);
			expect(updated?.spec.source).toMatchObject({ image: "nginx:1.27.3" });
			expect((await revisionsOf(web?.id ?? "")).map((r) => r.number).sort()).toEqual([1, 2]);
			// The removed service is untouched.
			expect((await revisionsOf(db?.id ?? "")).length).toBe(1);

			// Only the services in the new file are deployed, dependencies first.
			const deployed = engine.deploys.map((d) => d.serviceId);
			const cache = rows.find((r) => r.name === "shop-cache");
			expect(new Set(deployed)).toEqual(new Set([web?.id, cache?.id]));
			expect((await stacksIn(env))[0]?.yaml).toBe(CHANGED);
		});

		it("prunes services that left the file only with the explicit flag", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const [db] = await servicesOf(created.id);
			engine.teardowns.length = 0;
			const result = await owner.caller.compose.redeploy({
				id: created.id,
				source: { yaml: CHANGED },
				prune: true,
				deploy: false,
			});
			expect(result.pruned).toEqual(["shop-db"]);
			expect(result.removedFromFile).toEqual([]);
			expect(engine.teardowns).toEqual([{ serviceId: db?.id, purgeVolumes: false }]);
			expect((await servicesOf(created.id)).map((r) => r.name).sort()).toEqual([
				"shop-cache",
				"shop-web",
			]);
			const trail = await owner.caller.audit.list({ action: "service.delete", limit: 50 });
			expect(trail.items.some((a) => a.resourceId === db?.id && a.metadata.pruned === true)).toBe(
				true,
			);
		});

		it("keeps a service whose workload cannot be removed and says why", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			engine.rejectTeardown = new AppError("AGENT_OFFLINE", "The node is offline.");
			const result = await owner.caller.compose.redeploy({
				id: created.id,
				source: { yaml: CHANGED },
				prune: true,
				deploy: false,
			});
			expect(result.pruned).toEqual([]);
			expect(result.pruneFailures).toEqual([{ name: "shop-db", message: "The node is offline." }]);
			expect((await servicesOf(created.id)).map((r) => r.name)).toContain("shop-db");
		});

		it("does not write a revision for a service whose spec did not change, and deploys everything again", async () => {
			const env = await newEnv();
			const created = await create(env);
			await settleRollouts();
			engine.deploys.length = 0;
			const result = await owner.caller.compose.redeploy({
				id: created.id,
				prune: false,
				deploy: true,
			});
			await settleRollouts();
			expect(result.changes.every((c) => c.kind === "unchanged")).toBe(true);
			for (const row of await servicesOf(created.id)) {
				expect(await revisionsOf(row.id)).toHaveLength(1);
			}
			expect(engine.deploys).toHaveLength(2);
		});

		it("keeps what the compose file cannot express: domains, replicas, placement", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const web = (await servicesOf(created.id)).find((r) => r.name === "shop-web");
			await owner.caller.service.update({
				id: web?.id ?? "",
				spec: {
					...(web?.spec as object),
					replicas: 3,
					domains: [{ host: "shop.example.test", port: 80, path: "/", https: true }],
					exposure: "public",
				},
			} as never);
			await owner.caller.compose.redeploy({
				id: created.id,
				source: { yaml: CHANGED },
				prune: false,
				deploy: false,
			});
			const after = (await servicesOf(created.id)).find((r) => r.id === web?.id);
			expect(after?.spec.replicas).toBe(3);
			expect(after?.spec.domains.map((d) => d.host)).toEqual(["shop.example.test"]);
			expect(after?.spec.exposure).toBe("public");
			expect(after?.spec.source).toMatchObject({ image: "nginx:1.27.3" });
		});

		it("rejects a blocked file and changes nothing", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			expect(
				await codeOf(() =>
					owner.caller.compose.redeploy({
						id: created.id,
						source: { yaml: "services:\n  web:\n    image: x\n    privileged: true\n" },
						prune: true,
						deploy: true,
					}),
				),
			).toBe("BAD_REQUEST");
			expect((await stacksIn(env))[0]?.yaml).toBe(STACK);
			expect(await servicesOf(created.id)).toHaveLength(2);
		});

		it("rolls back every change when policy rejects one service of the new file", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			await owner.caller.settings.update({
				allowedRegistries: ["registry.internal.example"],
			} as never);
			try {
				expect(
					await codeOf(() =>
						owner.caller.compose.redeploy({
							id: created.id,
							source: { yaml: CHANGED },
							prune: false,
							deploy: false,
						}),
					),
				).toBe("UNPROCESSABLE_CONTENT");
			} finally {
				await owner.caller.settings.update({ allowedRegistries: [] } as never);
			}
			expect((await servicesOf(created.id)).map((r) => r.name).sort()).toEqual([
				"shop-db",
				"shop-web",
			]);
			expect((await stacksIn(env))[0]?.yaml).toBe(STACK);
		});

		it("updates a managed secret when its value changes and keeps masked values", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const stored = async () => {
				const [row] = await secretsIn(env);
				return row ? h.deps.keyring.decrypt(row.value, `secret.value:${row.id}`) : null;
			};
			expect(await stored()).toBe(PASSWORD_VALUE);

			// Saving the masked text back keeps the stored credential.
			const shown = (await owner.caller.compose.get({ id: created.id })).envText;
			await owner.caller.compose.redeploy({
				id: created.id,
				envText: `${shown}\nEXTRA=1`,
				prune: false,
				deploy: false,
			});
			expect(await stored()).toBe(PASSWORD_VALUE);

			await owner.caller.compose.redeploy({
				id: created.id,
				envText: "DB_PASSWORD=rotated-value-123\nNAME=acme",
				prune: false,
				deploy: false,
			});
			expect(await stored()).toBe("rotated-value-123");
			expect((await owner.caller.compose.get({ id: created.id })).envText).toBe(
				"DB_PASSWORD=********\nNAME=acme",
			);
			expect(
				await codeOf(() =>
					owner.caller.compose.redeploy({
						id: created.id,
						envText: "API_TOKEN=********",
						prune: false,
						deploy: false,
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("re-reads a git source on redeploy", async () => {
			const env = await newEnv();
			const created = await owner.caller.compose.create({
				environmentId: env,
				name: "Gitty",
				nodeId,
				source: {
					kind: "git",
					gitProviderId: providerId,
					repoUrl: "https://github.com/acme/shop.git",
					composePath: "docker-compose.yml",
				},
				envText: ENV,
				deploy: false,
			});
			repo.files["docker-compose.yml"] = CHANGED;
			try {
				const result = await owner.caller.compose.redeploy({
					id: created.id,
					prune: false,
					deploy: false,
				});
				expect(result.changes.find((c) => c.name === "gitty-cache")?.kind).toBe("create");
				expect((await stacksIn(env))[0]?.yaml).toBe(CHANGED);
			} finally {
				repo.files["docker-compose.yml"] = STACK;
			}
		});

		it("does not let a paste stack take a ref or a git stack take YAML", async () => {
			const env = await newEnv();
			const pasted = await create(env, { deploy: false });
			expect(
				await codeOf(() => owner.caller.compose.diff({ id: pasted.id, source: { ref: "dev" } })),
			).toBe("BAD_REQUEST");
			const env2 = await newEnv();
			const gitStack = await owner.caller.compose.create({
				environmentId: env2,
				name: "Gitty",
				nodeId,
				source: {
					kind: "git",
					gitProviderId: providerId,
					repoUrl: "https://github.com/acme/shop.git",
				},
				envText: ENV,
				deploy: false,
			});
			expect(
				await codeOf(() =>
					owner.caller.compose.diff({ id: gitStack.id, source: { yaml: CHANGED } }),
				),
			).toBe("BAD_REQUEST");
		});
	});

	describe("delete", () => {
		it("tears down dependents first, then removes services, secrets and the stack", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const rows = await servicesOf(created.id);
			engine.teardowns.length = 0;
			await owner.caller.compose.delete({ id: created.id, purgeVolumes: true });
			expect(engine.teardowns.map((t) => t.serviceId)).toEqual(rows.map((r) => r.id).reverse());
			expect(engine.teardowns.every((t) => t.purgeVolumes)).toBe(true);
			expect(await servicesOf(created.id)).toHaveLength(0);
			expect(await secretsIn(env)).toHaveLength(0);
			expect(await stacksIn(env)).toHaveLength(0);
			const trail = await owner.caller.audit.list({ action: "compose.delete" });
			expect(trail.items.some((a) => a.resourceId === created.id)).toBe(true);
		});

		it("keeps the stack when a node cannot be reached, and deletes with force", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			engine.rejectTeardown = new AppError("AGENT_OFFLINE", "The node is offline.");
			expect(await codeOf(() => owner.caller.compose.delete({ id: created.id }))).toBe("CONFLICT");
			expect(await stacksIn(env)).toHaveLength(1);
			expect(await servicesOf(created.id)).toHaveLength(2);
			// With force the engine decides; a refusing fake still refuses, a forgiving one proceeds.
			engine.rejectTeardown = null;
			await owner.caller.compose.delete({ id: created.id, force: true });
			expect(await stacksIn(env)).toHaveLength(0);
		});

		it("keeps a secret that another service still uses", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			await owner.caller.service.create({
				environmentId: env,
				name: "other-app",
				spec: {
					source: { type: "image", image: "nginx:1.27" },
					nodeId,
					secretEnv: [{ name: "PW", secretName: "apps-shop-DB_PASSWORD" }],
				},
			} as never);
			await owner.caller.compose.delete({ id: created.id });
			expect((await secretsIn(env)).map((s) => s.name)).toEqual(["apps-shop-DB_PASSWORD"]);
		});
	});

	describe("permissions", () => {
		it("viewers read but cannot preview, create, change or delete", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			expect((await viewer.caller.compose.get({ id: created.id })).name).toBe("Shop");
			const input = { environmentId: env, name: "X", nodeId, source: paste(STACK) };
			expect(await codeOf(() => viewer.caller.compose.preview(input))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.compose.create(input))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.compose.diff({ id: created.id }))).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					viewer.caller.compose.redeploy({ id: created.id, prune: false, deploy: false }),
				),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.compose.delete({ id: created.id }))).toBe(
				"FORBIDDEN",
			);
		});

		it("needs deploy permission to deploy, delete permission to prune and secret permission for secrets", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const editor = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, ["service:read", "service:update"]),
				"editor",
			);
			expect(
				await codeOf(() =>
					editor.caller.compose.redeploy({ id: created.id, prune: false, deploy: true }),
				),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					editor.caller.compose.redeploy({ id: created.id, prune: true, deploy: false }),
				),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					editor.caller.compose.redeploy({ id: created.id, prune: false, deploy: false }),
				),
			).toBe("OK");
			expect(
				await codeOf(() =>
					editor.caller.compose.redeploy({
						id: created.id,
						envText: "DB_PASSWORD=another-password-1\nNAME=acme",
						prune: false,
						deploy: false,
					}),
				),
			).toBe("FORBIDDEN");
			const creator = await h.addUser(
				orgId,
				await h.addCustomRole(orgId, ["service:read", "service:create"]),
				"creator",
			);
			const env2 = await newEnv();
			expect(
				await codeOf(() =>
					creator.caller.compose.create({
						environmentId: env2,
						name: "Shop",
						nodeId,
						source: paste(STACK),
						envText: ENV,
						deploy: false,
					}),
				),
			).toBe("FORBIDDEN");
			expect(await stacksIn(env2)).toHaveLength(0);
			expect(await secretsIn(env2)).toHaveLength(0);
		});

		it("stack rows never hold more than one environment's services", async () => {
			const env = await newEnv();
			const created = await create(env, { deploy: false });
			const rows = await h.db.db
				.select({ id: service.id })
				.from(service)
				.where(and(eq(service.stackId, created.id), inArray(service.environmentId, [env])));
			expect(rows).toHaveLength(2);
		});
	});
});
