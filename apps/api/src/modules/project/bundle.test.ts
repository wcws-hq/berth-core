import {
	auditLog,
	composeStack,
	deployment,
	environment,
	gitProvider,
	instanceSetting,
	node,
	project,
	projectTag,
	secret,
	service,
	tag,
	toEnvelope,
} from "@wcws/db";
import { newId, type ProjectBundle } from "@wcws/shared";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import type { ImportResult } from "./bundle";

const SECRET_VALUE = "S3cr3t-Value-Zq81xw";
const PROVIDER_TOKEN = "ghp_testtesttesttest";
const REGISTRY_PASSWORD = "Reg1stry-Pass-Zq81xw";
const STACK_PASSWORD = "stack-stack-stack";
const SCHEDULE_MARKER = "schedule-marker-Zq81xw";
const PLAIN_PASSWORD = "plain-plain-plain";
const PLAIN_BUILD_TOKEN = "npm_Zq81xwBuildTokenValue1234567890";
const IMAGE_HOST = "registry.example.com";
let enforceLimits = false;

type Mutable = Record<string, unknown>;

/** A small valid bundle for hand-made (hostile) imports. */
const baseBundle = (): Mutable & {
	services: Mutable[];
	environments: Mutable[];
	nodes: Mutable[];
	stacks: Mutable[];
} => ({
	format: "wcws.project",
	version: 1,
	project: { name: "Imported", slug: "imported", description: "hand made" },
	tags: [],
	environments: [
		{ ref: "env-1", name: "Production", slug: "production", podSecurity: "restricted" },
	],
	nodes: [{ ref: "node-1", name: "edge", runtime: "docker" }],
	gitProviders: [],
	registries: [],
	services: [
		{
			environmentRef: "env-1",
			name: "web",
			kind: "app",
			nodeRef: "node-1",
			spec: {
				source: { type: "image", image: "nginx:1.27.2" },
				replicas: 1,
				ports: [{ container: 80 }],
			},
			requires: {},
		},
	],
	secrets: [],
	stacks: [],
});

describe("project export and import", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let orgA: string;
	let nodeA: string;
	let providerA: string;
	let registryA: string;
	let sourceProjectId: string;
	let prodId: string;
	let stagingId: string;

	let orgB: string;
	let ownerB: Actor;
	let nodeB: string;
	let providerB: string;
	let registryB: string;

	let counter = 0;
	const slugOf = () => `imp-${++counter}`;
	const keyOf = () => `import-key-${++counter}-${Math.random().toString(36).slice(2, 10)}`;

	const insertProvider = async (orgId: string, name: string, kind = "github") => {
		const id = newId("gpr");
		await h.db.db.insert(gitProvider).values({
			id,
			organizationId: orgId,
			name,
			kind,
			token: toEnvelope(h.deps.keyring.encrypt(PROVIDER_TOKEN, `git_provider.token:${id}`)),
			webhookSecret: toEnvelope(
				h.deps.keyring.encrypt("whsec-Zq81xw", `git_provider.webhook_secret:${id}`),
			),
		});
		return id;
	};

	/** Import into org B with everything mapped, as the wizard does. */
	const importInto = (
		caller: Actor["caller"],
		bundle: unknown,
		extra: Record<string, unknown> = {},
	) =>
		caller.project.import({
			bundle,
			nodeMap: { "node-1": nodeB, "node-2": nodeB, "node-3": nodeB },
			projectSlug: slugOf(),
			idempotencyKey: keyOf(),
			...extra,
		});

	const counts = async (orgId: string) => ({
		projects: (await h.db.db.select().from(project).where(eq(project.organizationId, orgId)))
			.length,
		environments: (
			await h.db.db.select().from(environment).where(eq(environment.organizationId, orgId))
		).length,
		services: (await h.db.db.select().from(service).where(eq(service.organizationId, orgId)))
			.length,
		stacks: (
			await h.db.db.select().from(composeStack).where(eq(composeStack.organizationId, orgId))
		).length,
		tags: (await h.db.db.select().from(tag).where(eq(tag.organizationId, orgId))).length,
		secrets: (
			await h.db.db.select({ id: secret.id }).from(secret).where(eq(secret.organizationId, orgId))
		).length,
		deployments: (
			await h.db.db.select().from(deployment).where(eq(deployment.organizationId, orgId))
		).length,
		keys: (
			await h.db.db
				.select()
				.from(instanceSetting)
				.where(
					and(
						eq(instanceSetting.organizationId, orgId),
						like(instanceSetting.key, "project.import:%"),
					),
				)
		).length,
	});

	beforeAll(async () => {
		h = await createHarness();
		// Most tests import dozens of bundles as one user; the limiter itself is exercised once, below.
		const hit = h.deps.limiter.hit.bind(h.deps.limiter);
		vi.spyOn(h.deps.limiter, "hit").mockImplementation((key, rule) =>
			enforceLimits ? hit(key, rule) : { ok: true },
		);
		orgA = await h.createOrg("Source");
		owner = await h.addUser(orgA, "owner");
		developer = await h.addUser(orgA, "developer");
		viewer = await h.addUser(orgA, "viewer");
		nodeA = await h.addNode(orgA);
		providerA = await insertProvider(orgA, "acme-github");
		registryA = (
			await owner.caller.registry.create({
				name: "acme-registry",
				host: IMAGE_HOST,
				username: "ci",
				password: REGISTRY_PASSWORD,
			})
		).id;

		orgB = await h.createOrg("Target");
		ownerB = await h.addUser(orgB, "owner", "ownerB");
		nodeB = await h.addNode(orgB);
		providerB = await insertProvider(orgB, "target-github");
		registryB = (
			await ownerB.caller.registry.create({
				name: "target-registry",
				host: IMAGE_HOST,
				username: "ci",
				password: REGISTRY_PASSWORD,
			})
		).id;

		// The project that gets exported.
		const proj = await owner.caller.project.create({ name: "Storefront", description: "Shop" });
		sourceProjectId = proj.id;
		prodId = (await owner.caller.environment.create({ projectId: proj.id, name: "Production" })).id;
		stagingId = (await owner.caller.environment.create({ projectId: proj.id, name: "Staging" })).id;
		for (const name of ["api-key", "conf-token", "pg-password", "stack-token"]) {
			await owner.caller.secret.create({ environmentId: prodId, name, value: SECRET_VALUE });
		}
		await owner.caller.secret.create({
			environmentId: stagingId,
			name: "stack-token",
			value: SECRET_VALUE,
		});
		const web = await owner.caller.service.create({
			environmentId: prodId,
			name: "web",
			spec: sampleSpec(nodeA, {
				env: { LOG_LEVEL: "info", DB_PASSWORD: PLAIN_PASSWORD },
				secretEnv: [{ name: "API_KEY", secretName: "api-key" }],
				configMounts: [
					{
						mountPath: "/etc/app",
						files: [
							{ name: "app.conf", content: "plain=1" },
							{ name: "token", secret: true, secretName: "conf-token" },
						],
					},
				],
			}),
		});
		await owner.caller.service.create({
			environmentId: prodId,
			name: "api",
			spec: sampleSpec(nodeA, {
				source: { type: "image", image: `${IMAGE_HOST}/acme/api:1.0.0`, registryId: registryA },
			}),
		});
		await owner.caller.service.create({
			environmentId: prodId,
			name: "worker",
			spec: sampleSpec(nodeA, {
				source: {
					type: "git",
					repoUrl: "https://github.com/acme/shop.git",
					ref: "main",
					gitProviderId: providerA,
					watchPaths: ["worker/**"],
					build: { type: "dockerfile", args: { NPM_TOKEN: PLAIN_BUILD_TOKEN, NODE_VERSION: "22" } },
				},
				ports: [],
			}),
		});
		await owner.caller.service.create({
			environmentId: prodId,
			name: "db",
			spec: sampleSpec(nodeA, {
				source: { type: "image", image: "postgres:16.4" },
				ports: [{ container: 5432 }],
				exposure: "internal",
				secretEnv: [{ name: "POSTGRES_PASSWORD", secretName: "pg-password" }],
				database: { engine: "postgres", version: "16", databaseName: "shop", username: "shop" },
			}),
		});
		await owner.caller.schedule.create({
			serviceId: web.id,
			name: "nightly",
			cron: "0 3 * * *",
			command: `echo ${SCHEDULE_MARKER}`,
		});

		// A compose stack whose .env holds a credential.
		const stackId = newId("stk");
		await h.db.db.insert(composeStack).values({
			id: stackId,
			organizationId: orgA,
			environmentId: stagingId,
			name: "Shop stack",
			slug: "shop",
			sourceKind: "git",
			git: {
				gitProviderId: providerA,
				repoUrl: "https://github.com/acme/shop.git",
				ref: "main",
				composePath: "deploy/compose.yml",
			},
			yaml: "services:\n  cache:\n    image: redis:7.4\n",
			envText: toEnvelope(
				h.deps.keyring.encrypt(
					`PORT=8080\nDB_PASSWORD=${STACK_PASSWORD}\n`,
					`compose_stack.env_text:${stackId}`,
				),
			),
			nodeId: nodeA,
			namePrefix: "shop",
		});
		const cache = await owner.caller.service.create({
			environmentId: stagingId,
			name: "shop-cache",
			spec: sampleSpec(nodeA, {
				source: { type: "image", image: "redis:7.4" },
				ports: [{ container: 6379 }],
				exposure: "internal",
				secretEnv: [{ name: "TOKEN", secretName: "stack-token" }],
			}),
		});
		await h.db.db.update(service).set({ stackId }).where(eq(service.id, cache.id));

		const tagId = newId("tag");
		await h.db.db
			.insert(tag)
			.values({ id: tagId, organizationId: orgA, name: "shop", color: "teal" });
		await h.db.db.insert(projectTag).values({ organizationId: orgA, projectId: proj.id, tagId });
	});
	afterAll(async () => {
		await h.close();
	});

	describe("export", () => {
		let bundle: ProjectBundle;
		let json: string;

		beforeAll(async () => {
			bundle = await owner.caller.project.export({ projectId: sourceProjectId });
			json = JSON.stringify(bundle);
		});

		it("describes the project, tags, environments, services and stack with bundle-local refs", () => {
			expect(bundle).toMatchObject({
				format: "wcws.project",
				version: 1,
				project: { name: "Storefront", description: "Shop" },
				tags: [{ name: "shop", color: "teal" }],
			});
			expect(bundle.environments.map((e) => [e.ref, e.slug])).toEqual([
				["env-1", "production"],
				["env-2", "staging"],
			]);
			expect(bundle.nodes).toEqual([
				{ ref: "node-1", name: expect.any(String), runtime: "docker" },
			]);
			expect(bundle.services.map((s) => s.name).sort()).toEqual([
				"api",
				"db",
				"shop-cache",
				"web",
				"worker",
			]);
			for (const s of bundle.services) expect(s.nodeRef).toBe("node-1");
			const cache = bundle.services.find((s) => s.name === "shop-cache");
			expect(cache?.stackRef).toBe("stack-1");
			expect(bundle.stacks).toHaveLength(1);
		});

		it("replaces node, provider, registry and certificate ids by refs and requires entries", () => {
			for (const id of [nodeA, providerA, registryA, orgA, prodId, stagingId, sourceProjectId]) {
				expect(json).not.toContain(id);
			}
			expect(json).not.toContain('"nodeId"');
			expect(json).not.toContain("gitProviderId");
			expect(json).not.toContain("registryId");
			expect(json).not.toContain("certificateId");
			const api = bundle.services.find((s) => s.name === "api");
			expect(api?.requires.registryHost).toBe(IMAGE_HOST);
			const worker = bundle.services.find((s) => s.name === "worker");
			expect(worker?.requires.gitProviderRef).toBe("git-1");
			expect(bundle.gitProviders).toEqual([
				{ ref: "git-1", name: "acme-github", kind: "github", baseUrl: null },
			]);
			expect(bundle.registries).toEqual([{ host: IMAGE_HOST }]);
			expect(worker?.spec.source).toMatchObject({ watchPaths: ["worker/**"] });
		});

		it("lists secret names only and never a value, token or password", () => {
			expect(bundle.secrets).toEqual([
				{ environmentRef: "env-1", name: "api-key" },
				{ environmentRef: "env-1", name: "conf-token" },
				{ environmentRef: "env-1", name: "pg-password" },
				{ environmentRef: "env-2", name: "stack-token" },
			]);
			for (const leak of [
				SECRET_VALUE,
				PROVIDER_TOKEN,
				REGISTRY_PASSWORD,
				STACK_PASSWORD,
				"whsec-Zq81xw",
				"wenv1.",
				PLAIN_PASSWORD,
				PLAIN_BUILD_TOKEN,
			]) {
				expect(json).not.toContain(leak);
			}
		});

		it("keeps the secret references of the spec but not any value", () => {
			const web = bundle.services.find((s) => s.name === "web");
			expect(web?.spec.secretEnv).toEqual([{ name: "API_KEY", secretName: "api-key" }]);
			expect(web?.spec.env).toEqual({ LOG_LEVEL: "info" });
		});

		it("gives a database descriptor without credentials", () => {
			const db = bundle.services.find((s) => s.name === "db");
			expect(db?.kind).toBe("database");
			expect(Object.keys(db?.spec.database ?? {}).sort()).toEqual([
				"databaseName",
				"engine",
				"username",
				"version",
			]);
		});

		it("redacts the stack .env and lists the removed keys", () => {
			const stack = bundle.stacks[0];
			expect(stack).toMatchObject({
				ref: "stack-1",
				environmentRef: "env-2",
				slug: "shop",
				sourceKind: "git",
				git: {
					repoUrl: "https://github.com/acme/shop.git",
					ref: "main",
					composePath: "deploy/compose.yml",
				},
				secretKeys: ["DB_PASSWORD"],
				namePrefix: "shop",
				requires: { gitProviderRef: "git-1" },
			});
			expect(stack?.envText).toContain("PORT=8080");
			expect(stack?.envText).not.toContain("DB_PASSWORD");
		});

		it("leaves out schedules, deployments, revisions and notification references", () => {
			expect(json).not.toContain(SCHEDULE_MARKER);
			expect(json).not.toContain("nightly");
			expect(bundle.redactedValues).toEqual([
				{ environmentRef: "env-1", service: "web", field: "env", key: "DB_PASSWORD" },
				{ environmentRef: "env-1", service: "worker", field: "build.args", key: "NPM_TOKEN" },
			]);
			expect(Object.keys(bundle).sort()).toEqual([
				"environments",
				"format",
				"gitProviders",
				"nodes",
				"omitted",
				"project",
				"redactedValues",
				"registries",
				"secrets",
				"services",
				"stacks",
				"tags",
				"version",
			]);
		});

		it("audits the export without the content", async () => {
			const rows = await h.db.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.organizationId, orgA), eq(auditLog.action, "project.export")));
			expect(rows.length).toBeGreaterThan(0);
			const row = rows[rows.length - 1];
			expect(row?.resourceId).toBe(sourceProjectId);
			expect(row?.metadata).toMatchObject({
				environments: 2,
				services: 5,
				stacks: 1,
				secretNames: 4,
			});
			expect(JSON.stringify(row?.metadata)).not.toContain(SECRET_VALUE);
		});

		it("is not served for a project of another organization", async () => {
			expect(await codeOf(() => ownerB.caller.project.export({ projectId: sourceProjectId }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => owner.caller.project.export({ projectId: "prj_missing" }))).toBe(
				"NOT_FOUND",
			);
		});

		it("lets a viewer export (project:read) and nobody without it", async () => {
			expect(await codeOf(() => viewer.caller.project.export({ projectId: sourceProjectId }))).toBe(
				"OK",
			);
			const reader = await h.addUser(
				orgA,
				await h.addCustomRole(orgA, ["service:read"], "no-project"),
				"noproj",
			);
			expect(await codeOf(() => reader.caller.project.export({ projectId: sourceProjectId }))).toBe(
				"FORBIDDEN",
			);
		});

		describe("roundtrip into another organization", () => {
			let result: ImportResult;
			let before: Record<string, number>;

			beforeAll(async () => {
				before = await counts(orgB);
				result = await ownerB.caller.project.import({
					bundle,
					nodeMap: { "node-1": nodeB },
					gitProviderMap: { "git-1": providerB },
					registryMap: { [IMAGE_HOST]: registryB },
					idempotencyKey: keyOf(),
				});
			});

			it("creates the project, environments, services, stack and tags with ids of the new organization", async () => {
				expect(result.replayed).toBe(false);
				expect(result.project).toMatchObject({ name: "Storefront", slug: bundle.project.slug });
				expect(result.environments.map((e) => e.slug)).toEqual(["production", "staging"]);
				expect(result.services.map((s) => s.name).sort()).toEqual([
					"api",
					"db",
					"shop-cache",
					"web",
					"worker",
				]);
				expect(result.stacks).toHaveLength(1);
				expect(result.tags).toEqual([{ id: expect.any(String), name: "shop", created: true }]);
				const rows = await h.db.db.select().from(service).where(eq(service.organizationId, orgB));
				expect(rows).toHaveLength(5);
				for (const r of rows) {
					expect(r.nodeId).toBe(nodeB);
					expect(r.spec.nodeId).toBe(nodeB);
					expect(r.currentRevisionId).not.toBeNull();
				}
				const worker = rows.find((r) => r.name === "worker");
				expect(worker?.spec.source).toMatchObject({ type: "git", gitProviderId: providerB });
				const api = rows.find((r) => r.name === "api");
				expect(api?.spec.source).toMatchObject({ type: "image", registryId: registryB });
				const cache = rows.find((r) => r.name === "shop-cache");
				const stack = (
					await h.db.db.select().from(composeStack).where(eq(composeStack.organizationId, orgB))
				)[0];
				expect(cache?.stackId).toBe(stack?.id);
				expect(stack).toMatchObject({
					slug: "shop",
					sourceKind: "git",
					nodeId: nodeB,
					namePrefix: "shop",
					managedSecrets: [],
					git: { gitProviderId: providerB, composePath: "deploy/compose.yml" },
				});
				const plain = h.deps.keyring.decrypt(
					stack?.envText ?? "",
					`compose_stack.env_text:${stack?.id}`,
				);
				expect(plain).toContain("PORT=8080");
				expect(plain).not.toContain(STACK_PASSWORD);
				expect(plain).not.toContain("DB_PASSWORD");
			});

			it("reports the secrets to create and the stack keys to set, and creates neither", async () => {
				expect(result.secretsToCreate.map((s) => `${s.environmentSlug}/${s.name}`)).toEqual([
					"production/api-key",
					"production/conf-token",
					"production/pg-password",
					"staging/stack-token",
				]);
				expect(result.stackSecretKeys).toEqual([
					{ environmentSlug: "staging", stack: "shop", keys: ["DB_PASSWORD"] },
				]);
				expect(result.redactedValues).toEqual([
					{ environmentSlug: "production", service: "web", field: "env", key: "DB_PASSWORD" },
					{
						environmentSlug: "production",
						service: "worker",
						field: "build.args",
						key: "NPM_TOKEN",
					},
				]);
				expect(result.warnings).toEqual([]);
				const after = await counts(orgB);
				expect(after.secrets).toBe(before.secrets);
				expect(after.deployments).toBe(0);
			});

			it("exports to the same structure again", async () => {
				const again = await ownerB.caller.project.export({ projectId: result.project.id });
				expect(again.environments).toEqual(bundle.environments);
				expect(again.services).toEqual(bundle.services);
				// The removed credential keys are a hint for the importer; they are not stored on the stack.
				expect(again.stacks).toEqual(bundle.stacks.map((s) => ({ ...s, secretKeys: [] })));
				expect(again.secrets).toEqual(bundle.secrets);
				expect(again.tags).toEqual(bundle.tags);
			});

			it("audits the import with counts and names, no values", async () => {
				const rows = await h.db.db
					.select()
					.from(auditLog)
					.where(and(eq(auditLog.organizationId, orgB), eq(auditLog.action, "project.import")));
				const row = rows[rows.length - 1];
				expect(row?.resourceId).toBe(result.project.id);
				expect(row?.metadata).toMatchObject({
					environments: 2,
					services: 5,
					stacks: 1,
					tags: 1,
					secretsToCreate: 4,
				});
				expect(JSON.stringify(row?.metadata)).not.toContain(SECRET_VALUE);
				const created = await h.db.db
					.select()
					.from(auditLog)
					.where(and(eq(auditLog.organizationId, orgB), eq(auditLog.action, "service.create")));
				expect(created.length).toBeGreaterThanOrEqual(5);
			});
		});

		it("is importable into the same organization under another slug, reusing the existing tag", async () => {
			const result = await importInto(owner.caller, bundle, {
				nodeMap: { "node-1": nodeA },
				gitProviderMap: { "git-1": providerA },
				registryMap: { [IMAGE_HOST]: registryA },
				projectName: "Storefront copy",
			});
			expect(result.project.name).toBe("Storefront copy");
			expect(result.tags).toEqual([{ id: expect.any(String), name: "shop", created: false }]);
			expect((await h.db.db.select().from(tag).where(eq(tag.organizationId, orgA))).length).toBe(1);
		});
	});

	describe("node, provider and registry mapping", () => {
		it("refuses an import that leaves a node ref unmapped, listing the refs", async () => {
			const b = baseBundle();
			b.nodes.push({ ref: "node-2", name: "second", runtime: "docker" });
			b.services.push({
				...(b.services[0] as Mutable),
				name: "web-2",
				nodeRef: "node-2",
			});
			await expect(
				ownerB.caller.project.import({
					bundle: b,
					nodeMap: { "node-1": nodeB },
					projectSlug: slugOf(),
					idempotencyKey: keyOf(),
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("node-2") });
			await expect(
				ownerB.caller.project.import({
					bundle: b,
					nodeMap: {},
					projectSlug: slugOf(),
					idempotencyKey: keyOf(),
				}),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringMatching(/node-1, node-2/),
			});
		});

		it("refuses a node of another organization, an unknown node and a revoked node", async () => {
			const b = baseBundle();
			const input = (nodeId: string) => ({
				bundle: b,
				nodeMap: { "node-1": nodeId },
				projectSlug: slugOf(),
				idempotencyKey: keyOf(),
			});
			const before = await counts(orgB);
			expect(await codeOf(() => ownerB.caller.project.import(input(nodeA)))).toBe("BAD_REQUEST");
			expect(await codeOf(() => ownerB.caller.project.import(input("nod_nowhere")))).toBe(
				"BAD_REQUEST",
			);
			const revoked = await h.addNode(orgB, "revoked");
			await h.db.db.update(node).set({ status: "revoked" }).where(eq(node.id, revoked));
			expect(await codeOf(() => ownerB.caller.project.import(input(revoked)))).toBe("BAD_REQUEST");
			expect(await counts(orgB)).toEqual(before);
		});

		it("accepts an offline node and warns about a runtime change", async () => {
			const offline = await h.addNode(orgB, "offline");
			await h.db.db
				.update(node)
				.set({ status: "offline", runtime: "kubernetes" })
				.where(eq(node.id, offline));
			const result = await ownerB.caller.project.import({
				bundle: baseBundle(),
				nodeMap: { "node-1": offline },
				projectSlug: slugOf(),
				idempotencyKey: keyOf(),
			});
			expect(result.warnings.join(" ")).toMatch(/runs on kubernetes/);
		});

		it("refuses a git provider or registry of another organization", async () => {
			const b = baseBundle();
			b.gitProviders = [{ ref: "git-1", name: "gh", kind: "github", baseUrl: null }];
			(b.services[0] as Mutable).spec = {
				source: { type: "git", repoUrl: "https://github.com/acme/x.git", ref: "main" },
				ports: [{ container: 80 }],
			};
			(b.services[0] as Mutable).requires = { gitProviderRef: "git-1" };
			expect(
				await codeOf(() =>
					importInto(ownerB.caller, b, { gitProviderMap: { "git-1": providerA } }),
				),
			).toBe("BAD_REQUEST");

			const r = baseBundle();
			r.registries = [{ host: IMAGE_HOST }];
			(r.services[0] as Mutable).spec = {
				source: { type: "image", image: `${IMAGE_HOST}/acme/api:1.0.0` },
				ports: [{ container: 80 }],
			};
			(r.services[0] as Mutable).requires = { registryHost: IMAGE_HOST };
			expect(
				await codeOf(() =>
					importInto(ownerB.caller, r, { registryMap: { [IMAGE_HOST]: registryA } }),
				),
			).toBe("BAD_REQUEST");
		});

		it("refuses a provider whose host is not the repository's host", async () => {
			const gitlab = await insertProvider(orgB, "target-gitlab", "gitlab");
			const b = baseBundle();
			b.gitProviders = [{ ref: "git-1", name: "gh", kind: "github", baseUrl: null }];
			(b.services[0] as Mutable).spec = {
				source: { type: "git", repoUrl: "https://github.com/acme/x.git", ref: "main" },
				ports: [{ container: 80 }],
			};
			(b.services[0] as Mutable).requires = { gitProviderRef: "git-1" };
			await expect(
				importInto(ownerB.caller, b, { gitProviderMap: { "git-1": gitlab } }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("git provider"),
			});
		});

		it("refuses a registry whose host is not the image's host", async () => {
			const other = (
				await ownerB.caller.registry.create({
					name: "other-registry",
					host: "ghcr.io",
					username: "ci",
					password: REGISTRY_PASSWORD,
				})
			).id;
			const b = baseBundle();
			b.registries = [{ host: IMAGE_HOST }];
			(b.services[0] as Mutable).spec = {
				source: { type: "image", image: `${IMAGE_HOST}/acme/api:1.0.0` },
				ports: [{ container: 80 }],
			};
			(b.services[0] as Mutable).requires = { registryHost: IMAGE_HOST };
			await expect(
				importInto(ownerB.caller, b, { registryMap: { [IMAGE_HOST]: other } }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("registry"),
			});
		});

		it("imports without a provider or registry mapping and says what is missing", async () => {
			const b = baseBundle();
			b.gitProviders = [{ ref: "git-1", name: "gh", kind: "github", baseUrl: null }];
			b.registries = [{ host: IMAGE_HOST }];
			b.services = [
				{
					environmentRef: "env-1",
					name: "worker",
					kind: "app",
					nodeRef: "node-1",
					spec: {
						source: { type: "git", repoUrl: "https://github.com/acme/x.git", ref: "main" },
						ports: [{ container: 80 }],
					},
					requires: { gitProviderRef: "git-1" },
				},
				{
					environmentRef: "env-1",
					name: "api",
					kind: "app",
					nodeRef: "node-1",
					spec: {
						source: { type: "image", image: `${IMAGE_HOST}/acme/api:1.0.0` },
						ports: [{ container: 80 }],
					},
					requires: { registryHost: IMAGE_HOST, certificateHosts: ["api.example.com"] },
				},
			];
			b.stacks = [
				{
					ref: "stack-1",
					environmentRef: "env-1",
					name: "Stack",
					slug: "stack",
					sourceKind: "git",
					git: {
						repoUrl: "https://github.com/acme/x.git",
						ref: "main",
						composePath: "compose.yml",
					},
					yaml: "services: {}\n",
					envText: "A=1\n",
					secretKeys: [],
					nodeRef: "node-1",
					namePrefix: null,
					requires: { gitProviderRef: "git-1" },
				},
			];
			const result = await importInto(ownerB.caller, b);
			const text = result.warnings.join("\n");
			expect(text).toContain("Service worker: no git provider was chosen");
			expect(text).toContain(`no registry was chosen for ${IMAGE_HOST}`);
			expect(text).toContain("api.example.com used an uploaded certificate");
			expect(text).toContain("Stack Stack: no git provider was chosen");
			const rows = await h.db.db
				.select()
				.from(service)
				.where(eq(service.environmentId, result.environments[0]?.id ?? ""));
			const worker = rows.find((r) => r.name === "worker");
			expect(worker?.spec.source).not.toHaveProperty("gitProviderId");
			const stack = (
				await h.db.db
					.select()
					.from(composeStack)
					.where(eq(composeStack.id, result.stacks[0]?.id ?? ""))
			)[0];
			expect(stack).toMatchObject({ sourceKind: "paste", git: null });
		});
	});

	describe("hostile bundles", () => {
		const reject = (bundle: unknown, extra: Record<string, unknown> = {}) =>
			importInto(ownerB.caller, bundle, extra);

		it("rejects another version, format and a non-object", async () => {
			const old = { ...baseBundle(), version: 2 };
			await expect(reject(old)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("version"),
			});
			await expect(reject({ ...baseBundle(), format: "other" })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(await codeOf(() => reject("nope"))).toBe("BAD_REQUEST");
			expect(await codeOf(() => reject(null))).toBe("BAD_REQUEST");
			expect(await codeOf(() => reject(undefined))).toBe("BAD_REQUEST");
		});

		it("rejects unknown keys at the top, in entries and inside a spec, naming the path", async () => {
			expect(await codeOf(() => reject({ ...baseBundle(), extra: 1 }))).toBe("BAD_REQUEST");
			const entry = baseBundle();
			(entry.services[0] as Mutable).owner = "me";
			expect(await codeOf(() => reject(entry))).toBe("BAD_REQUEST");
			const spec = baseBundle();
			((spec.services[0] as Mutable).spec as Mutable).hostNetwork = true;
			await expect(reject(spec)).rejects.toMatchObject({
				message: expect.stringContaining("services.0.spec.hostNetwork"),
			});
			const nested = baseBundle();
			(((nested.services[0] as Mutable).spec as Mutable).source as Mutable).privileged = true;
			await expect(reject(nested)).rejects.toMatchObject({
				message: expect.stringContaining("services.0.spec.source.privileged"),
			});
		});

		it("rejects installation ids inside a spec", async () => {
			const withNode = baseBundle();
			((withNode.services[0] as Mutable).spec as Mutable).nodeId = nodeB;
			expect(await codeOf(() => reject(withNode))).toBe("BAD_REQUEST");
			const withProvider = baseBundle();
			(withProvider.services[0] as Mutable).spec = {
				source: { type: "git", repoUrl: "https://github.com/a/b.git", gitProviderId: providerB },
			};
			await expect(reject(withProvider)).rejects.toMatchObject({
				message: expect.stringContaining("services.0.spec.source.gitProviderId"),
			});
			const withRegistry = baseBundle();
			(withRegistry.services[0] as Mutable).spec = {
				source: { type: "image", image: "nginx:1.27.2", registryId: registryB },
			};
			await expect(reject(withRegistry)).rejects.toMatchObject({
				message: expect.stringContaining("services.0.spec.source.registryId"),
			});
			const withCert = baseBundle();
			(withCert.services[0] as Mutable).spec = {
				source: { type: "image", image: "nginx:1.27.2" },
				domains: [{ host: "a.example.com", port: 80, certificateId: "crt_x" }],
			};
			await expect(reject(withCert)).rejects.toMatchObject({
				message: expect.stringContaining("certificateId"),
			});
		});

		it("rejects a spec that fails ServiceSpecSchema and reports the path", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).ports = [{ container: 0 }];
			await expect(reject(b)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("services.0.spec.ports.0.container"),
			});
		});

		it("rejects dangling and duplicate references", async () => {
			const dangling = baseBundle();
			(dangling.services[0] as Mutable).environmentRef = "env-9";
			await expect(reject(dangling)).rejects.toMatchObject({
				message: expect.stringContaining("unknown environment ref"),
			});
			const noNode = baseBundle();
			(noNode.services[0] as Mutable).nodeRef = "node-9";
			await expect(reject(noNode)).rejects.toMatchObject({
				message: expect.stringContaining("unknown node ref"),
			});
			const noStack = baseBundle();
			(noStack.services[0] as Mutable).stackRef = "stack-9";
			await expect(reject(noStack)).rejects.toMatchObject({
				message: expect.stringContaining("unknown stack ref"),
			});
			const noProvider = baseBundle();
			(noProvider.services[0] as Mutable).requires = { gitProviderRef: "git-9" };
			expect(await codeOf(() => reject(noProvider))).toBe("BAD_REQUEST");
			const dupName = baseBundle();
			dupName.services.push({ ...(dupName.services[0] as Mutable) });
			await expect(reject(dupName)).rejects.toMatchObject({
				message: expect.stringContaining("duplicate service name"),
			});
			const dupEnv = baseBundle();
			dupEnv.environments.push({ ...(dupEnv.environments[0] as Mutable), ref: "env-2" });
			await expect(reject(dupEnv)).rejects.toMatchObject({
				message: expect.stringContaining("duplicate environment slug"),
			});
			const badSecretEnv = baseBundle();
			badSecretEnv.secrets = [{ environmentRef: "env-7", name: "x" }];
			expect(await codeOf(() => reject(badSecretEnv))).toBe("BAD_REQUEST");
			const kind = baseBundle();
			(kind.services[0] as Mutable).kind = "database";
			expect(await codeOf(() => reject(kind))).toBe("BAD_REQUEST");
		});

		it("rejects prototype-pollution keys anywhere", async () => {
			const raw = JSON.stringify(baseBundle()).replace(
				'"description":"hand made"',
				'"description":"x","__proto__":{"polluted":true}',
			);
			await expect(reject(JSON.parse(raw))).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("__proto__"),
			});
			const ctor = baseBundle();
			((ctor.services[0] as Mutable).spec as Mutable).env = { constructor: "x" };
			expect(await codeOf(() => reject(ctor))).toBe("BAD_REQUEST");
			expect(({} as Mutable).polluted).toBeUndefined();
		});

		it("rejects an oversized bundle and one nested too deeply", async () => {
			const big = baseBundle();
			big.stacks = Array.from({ length: 8 }, (_, i) => ({
				ref: `stack-${i + 1}`,
				environmentRef: "env-1",
				name: `S${i}`,
				slug: `s${i}`,
				sourceKind: "paste",
				yaml: "x".repeat(500 * 1024),
				envText: "",
				secretKeys: [],
				nodeRef: "node-1",
				namePrefix: null,
				requires: {},
			}));
			await expect(reject(big)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("larger than"),
			});
			let deep: unknown = "leaf";
			for (let i = 0; i < 200; i++) deep = { a: deep };
			await expect(reject({ ...baseBundle(), deep })).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("nested too deeply"),
			});
		});

		it("rejects too many services and long strings by their caps", async () => {
			const many = baseBundle();
			many.services = Array.from({ length: 257 }, (_, i) => ({
				...(many.services[0] as Mutable),
				name: `svc-${i}`,
			}));
			expect(await codeOf(() => reject(many))).toBe("BAD_REQUEST");
			const long = baseBundle();
			(long.project as Mutable).description = "d".repeat(501);
			expect(await codeOf(() => reject(long))).toBe("BAD_REQUEST");
		});

		it("rejects a malformed idempotency key and oversized maps at the input", async () => {
			expect(
				await codeOf(() =>
					ownerB.caller.project.import({
						bundle: baseBundle(),
						nodeMap: {},
						idempotencyKey: "short",
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					ownerB.caller.project.import({
						bundle: baseBundle(),
						nodeMap: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`node-${i}`, "x"])),
						idempotencyKey: keyOf(),
					}),
				),
			).toBe("BAD_REQUEST");
		});
	});

	describe("policy and atomicity", () => {
		it("rolls everything back when one service violates policy, and leaves the key unused", async () => {
			const b = baseBundle();
			b.tags = [{ name: "rolled-back", color: "red" }];
			b.stacks = [
				{
					ref: "stack-1",
					environmentRef: "env-1",
					name: "Stack",
					slug: "stack",
					sourceKind: "paste",
					yaml: "services: {}\n",
					envText: "A=1\n",
					secretKeys: [],
					nodeRef: "node-1",
					namePrefix: null,
					requires: {},
				},
			];
			b.services.push({
				...(b.services[0] as Mutable),
				name: "bad",
				spec: {
					source: { type: "image", image: "nginx:1.27.2" },
					ports: [{ container: 80 }],
					// The environment is restricted; a baseline workload is refused.
					security: { profile: "baseline" },
				},
			});
			const key = keyOf();
			const before = await counts(orgB);
			await expect(
				ownerB.caller.project.import({
					bundle: b,
					nodeMap: { "node-1": nodeB },
					projectSlug: "never-created",
					idempotencyKey: key,
				}),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
			expect(await counts(orgB)).toEqual(before);
			expect(
				(await h.db.db.select().from(project).where(eq(project.slug, "never-created"))).length,
			).toBe(0);
			expect(
				await h.db.db
					.select()
					.from(tag)
					.where(and(eq(tag.organizationId, orgB), eq(tag.name, "rolled-back"))),
			).toHaveLength(0);
			const violation = await h.db.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.organizationId, orgB), eq(auditLog.action, "policy.violation")));
			expect(violation.some((r) => (r.metadata as Mutable).attempted === "project.import")).toBe(
				true,
			);

			// The same key works once the bundle is fixed.
			((b.services[1] as Mutable).spec as Mutable).security = { profile: "restricted" };
			const ok = await ownerB.caller.project.import({
				bundle: b,
				nodeMap: { "node-1": nodeB },
				projectSlug: "now-created",
				idempotencyKey: key,
			});
			expect(ok.replayed).toBe(false);
			expect(ok.services).toHaveLength(2);
		});

		it("applies the organization policy to every service (published ports need the policy)", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).ports = [
				{ container: 80, publish: { hostPort: 18080 } },
			];
			expect(await codeOf(() => importInto(ownerB.caller, b))).toBe("UNPROCESSABLE_CONTENT");
		});

		it("does not fail on secrets that do not exist and does not create them", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).secretEnv = [
				{ name: "TOKEN", secretName: "missing-token" },
			];
			const before = await counts(orgB);
			const result = await importInto(ownerB.caller, b);
			expect(result.secretsToCreate).toEqual([
				{ environmentId: expect.any(String), environmentSlug: "production", name: "missing-token" },
			]);
			expect((await counts(orgB)).secrets).toBe(before.secrets);
		});

		it("still rejects every other violation when secrets are missing", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).secretEnv = [
				{ name: "TOKEN", secretName: "missing-token" },
			];
			((b.services[0] as Mutable).spec as Mutable).security = { profile: "baseline" };
			expect(await codeOf(() => importInto(ownerB.caller, b))).toBe("UNPROCESSABLE_CONTENT");
		});

		it("imports an app that links a database listed after it, and keeps only names", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).databaseLinks = [
				{ env: "DATABASE_URL", service: "db" },
			];
			b.services.push({
				environmentRef: "env-1",
				name: "db",
				kind: "database",
				nodeRef: "node-1",
				spec: {
					source: { type: "image", image: "postgres:16.4" },
					exposure: "internal",
					database: { engine: "postgres", version: "16", databaseName: "shop", username: "shop" },
				},
				requires: {},
			} as never);
			const result = await importInto(ownerB.caller, b);
			expect(result.services.map((s) => s.name)).toEqual(["web", "db"]);
			const [web] = await h.db.db
				.select()
				.from(service)
				.where(and(eq(service.organizationId, orgB), eq(service.id, result.services[0]?.id ?? "")));
			expect(web?.spec.databaseLinks).toEqual([
				{ env: "DATABASE_URL", service: "db", part: "url" },
			]);
		});

		it("refuses a link to a database that is not in the bundle, and writes nothing", async () => {
			const b = baseBundle();
			((b.services[0] as Mutable).spec as Mutable).databaseLinks = [
				{ env: "DATABASE_URL", service: "ghost" },
			];
			const before = await counts(orgB);
			expect(await codeOf(() => importInto(ownerB.caller, b))).toBe("BAD_REQUEST");
			expect(await counts(orgB)).toEqual(before);
		});

		it("cleans credential-looking entries out of a hand-edited stack .env again", async () => {
			const b = baseBundle();
			b.stacks = [
				{
					ref: "stack-1",
					environmentRef: "env-1",
					name: "Stack",
					slug: "stack",
					sourceKind: "paste",
					yaml: "services: {}\n",
					envText: `PORT=80\nAPI_TOKEN=${STACK_PASSWORD}\n`,
					secretKeys: ["OLD_KEY"],
					nodeRef: "node-1",
					namePrefix: null,
					requires: {},
				},
			];
			const result = await importInto(ownerB.caller, b);
			expect(result.stackSecretKeys).toEqual([
				{ environmentSlug: "production", stack: "stack", keys: ["API_TOKEN", "OLD_KEY"] },
			]);
			const row = (
				await h.db.db
					.select()
					.from(composeStack)
					.where(eq(composeStack.id, result.stacks[0]?.id ?? ""))
			)[0];
			const plain = h.deps.keyring.decrypt(row?.envText ?? "", `compose_stack.env_text:${row?.id}`);
			expect(plain).toContain("PORT=80");
			expect(plain).not.toContain(STACK_PASSWORD);
		});

		it("conflicts on an existing slug and accepts an override", async () => {
			const b = baseBundle();
			await ownerB.caller.project.import({
				bundle: b,
				nodeMap: { "node-1": nodeB },
				projectSlug: "taken-slug",
				idempotencyKey: keyOf(),
			});
			await expect(
				ownerB.caller.project.import({
					bundle: b,
					nodeMap: { "node-1": nodeB },
					projectSlug: "taken-slug",
					idempotencyKey: keyOf(),
				}),
			).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("taken-slug") });
			expect(
				await codeOf(() =>
					ownerB.caller.project.import({
						bundle: b,
						nodeMap: { "node-1": nodeB },
						projectSlug: "other-slug",
						idempotencyKey: keyOf(),
					}),
				),
			).toBe("OK");
		});

		it("refuses a baseline environment when policy disallows it", async () => {
			const b = baseBundle();
			(b.environments[0] as Mutable).podSecurity = "baseline";
			const outcome = await codeOf(() => importInto(ownerB.caller, b));
			expect(outcome).toBe("UNPROCESSABLE_CONTENT");
		});
	});

	describe("idempotency", () => {
		it("replays the first result for the same key and payload", async () => {
			const b = baseBundle();
			const input = {
				bundle: b,
				nodeMap: { "node-1": nodeB },
				projectSlug: slugOf(),
				idempotencyKey: keyOf(),
			};
			const before = await counts(orgB);
			const first = await ownerB.caller.project.import(input);
			const second = await ownerB.caller.project.import(input);
			expect(first.replayed).toBe(false);
			expect(second.replayed).toBe(true);
			expect(second.project.id).toBe(first.project.id);
			expect(second.services).toEqual(first.services);
			const after = await counts(orgB);
			expect(after.projects).toBe(before.projects + 1);
			expect(after.services).toBe(before.services + 1);
			expect(after.keys).toBe(before.keys + 1);
		});

		it("conflicts when the key is reused with another payload", async () => {
			const key = keyOf();
			const slugA = slugOf();
			await ownerB.caller.project.import({
				bundle: baseBundle(),
				nodeMap: { "node-1": nodeB },
				projectSlug: slugA,
				idempotencyKey: key,
			});
			const changed = baseBundle();
			(changed.project as Mutable).description = "another";
			expect(
				await codeOf(() =>
					ownerB.caller.project.import({
						bundle: changed,
						nodeMap: { "node-1": nodeB },
						projectSlug: slugA,
						idempotencyKey: key,
					}),
				),
			).toBe("CONFLICT");
			expect(
				await codeOf(() =>
					ownerB.caller.project.import({
						bundle: baseBundle(),
						nodeMap: { "node-1": nodeB },
						projectSlug: slugOf(),
						idempotencyKey: key,
					}),
				),
			).toBe("CONFLICT");
		});

		it("lets two concurrent identical requests create the project once", async () => {
			const input = {
				bundle: baseBundle(),
				nodeMap: { "node-1": nodeB },
				projectSlug: slugOf(),
				idempotencyKey: keyOf(),
			};
			const before = await counts(orgB);
			const results = await Promise.all([
				ownerB.caller.project.import(input),
				ownerB.caller.project.import(input),
			]);
			expect(results[0].project.id).toBe(results[1].project.id);
			expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
			expect((await counts(orgB)).projects).toBe(before.projects + 1);
		});

		it("scopes keys to the organization", async () => {
			const key = keyOf();
			const b = baseBundle();
			await ownerB.caller.project.import({
				bundle: b,
				nodeMap: { "node-1": nodeB },
				projectSlug: slugOf(),
				idempotencyKey: key,
			});
			const other = await owner.caller.project.import({
				bundle: b,
				nodeMap: { "node-1": nodeA },
				projectSlug: slugOf(),
				idempotencyKey: key,
			});
			expect(other.replayed).toBe(false);
		});
	});

	describe("permissions", () => {
		it("lets a developer import (project, environment and service create) without secret:create", async () => {
			const result = await developer.caller.project.import({
				bundle: baseBundle(),
				nodeMap: { "node-1": nodeA },
				projectSlug: slugOf(),
				idempotencyKey: keyOf(),
			});
			expect(result.services).toHaveLength(1);
		});

		it("refuses a viewer", async () => {
			expect(
				await codeOf(() =>
					viewer.caller.project.import({
						bundle: baseBundle(),
						nodeMap: { "node-1": nodeA },
						idempotencyKey: keyOf(),
					}),
				),
			).toBe("FORBIDDEN");
		});

		it("refuses a role with project:create but without environment:create or service:create", async () => {
			const partial = await h.addUser(
				orgA,
				await h.addCustomRole(orgA, ["project:create", "project:read"], "partial"),
				"partial",
			);
			const before = await counts(orgA);
			expect(
				await codeOf(() =>
					partial.caller.project.import({
						bundle: baseBundle(),
						nodeMap: { "node-1": nodeA },
						projectSlug: slugOf(),
						idempotencyKey: keyOf(),
					}),
				),
			).toBe("FORBIDDEN");
			const noService = await h.addUser(
				orgA,
				await h.addCustomRole(orgA, ["project:create", "environment:create"], "noservice"),
				"noservice",
			);
			expect(
				await codeOf(() =>
					noService.caller.project.import({
						bundle: baseBundle(),
						nodeMap: { "node-1": nodeA },
						projectSlug: slugOf(),
						idempotencyKey: keyOf(),
					}),
				),
			).toBe("FORBIDDEN");
			expect(await counts(orgA)).toEqual(before);
		});

		it("refuses callers without a session", async () => {
			expect(await codeOf(() => h.anon.project.export({ projectId: sourceProjectId }))).toBe(
				"UNAUTHORIZED",
			);
		});

		it("rate limits imports per user", async () => {
			const limited = await h.addUser(orgB, "developer", "limited");
			enforceLimits = true;
			try {
				const codes: string[] = [];
				for (let i = 0; i < 11; i++) {
					codes.push(
						await codeOf(() =>
							limited.caller.project.import({ bundle: {}, nodeMap: {}, idempotencyKey: keyOf() }),
						),
					);
				}
				expect(codes.slice(0, 10).every((c) => c === "BAD_REQUEST")).toBe(true);
				expect(codes[10]).toBe("TOO_MANY_REQUESTS");
			} finally {
				enforceLimits = false;
			}
		});
	});
});
