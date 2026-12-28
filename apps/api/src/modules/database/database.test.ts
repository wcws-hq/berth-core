import { auditLog, secret, service } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { resolveDatabaseLinks } from "./service";

describe("database module", () => {
	let h: Harness;
	let engine: RecordingEngine;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;
	let envId: string;
	let otherEnvId: string;
	let nodeId: string;
	let orgId: string;

	const secretRows = (environmentId: string) =>
		h.db.db.select().from(secret).where(eq(secret.environmentId, environmentId));
	const plain = (row: { id: string; value: string }) =>
		h.deps.keyring.decrypt(row.value as never, `secret.value:${row.id}`);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Databases");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;

		const otherOrg = await h.createOrg("Elsewhere");
		other = await h.addUser(otherOrg, "owner", "other");
		const otherProject = await other.caller.project.create({ name: "Other" });
		otherEnvId = (
			await other.caller.environment.create({ projectId: otherProject.id, name: "Prod" })
		).id;

		installHub(new FakeHub());
		engine = new RecordingEngine(h.db.db);
		setDeployEngine(engine);
	});
	afterAll(async () => {
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});

	const create = (over: Record<string, unknown> = {}) =>
		owner.caller.database.create({
			environmentId: envId,
			nodeId,
			engine: "postgres",
			name: "orders",
			...over,
		} as never);

	it("lists the engines and versions that can be created", async () => {
		const engines = await viewer.caller.database.catalog();
		expect(engines.map((e) => e.engine).sort()).toEqual([
			"mariadb",
			"mongo",
			"mysql",
			"postgres",
			"redis",
		]);
		const pg = engines.find((e) => e.engine === "postgres");
		expect(pg).toMatchObject({ port: 5432, backups: true });
		expect(pg?.versions.map((v) => v.version)).toContain(pg?.defaultVersion);
		expect(engines.find((e) => e.engine === "redis")?.backups).toBe(false);
	});

	it("creates a valid database service with generated credentials and never leaks them", async () => {
		const before = engine.deploys.length;
		const created = await create();
		expect(created).toMatchObject({
			name: "orders",
			engine: "postgres",
			host: "orders",
			port: 5432,
			secretNames: ["orders-password"],
			deployError: null,
		});
		expect(created.deploymentId).toMatch(/^dep_/);

		const svc = await owner.caller.service.get({ id: created.id });
		expect(svc.kind).toBe("database");
		expect(svc.currentRevision).toBe(1);
		expect(svc.spec).toMatchObject({
			exposure: "internal",
			strategy: { type: "recreate" },
			database: { engine: "postgres", databaseName: "orders", username: "app" },
			secretEnv: [{ name: "POSTGRES_PASSWORD", secretName: "orders-password" }],
		});
		expect(svc.spec.source).toMatchObject({ type: "image" });
		expect(svc.spec.volumes[0]).toMatchObject({ sizeGiB: 5 });

		const [row] = await h.db.db
			.select()
			.from(secret)
			.where(and(eq(secret.environmentId, envId), eq(secret.name, "orders-password")));
		expect(row?.value.startsWith("wenv1.")).toBe(true);
		const password = plain(row as never);
		expect(password).toMatch(/^[A-Za-z0-9]{32}$/);

		const audits = await h.db.db.select().from(auditLog);
		const everything = JSON.stringify([created, svc, audits]);
		expect(everything).not.toContain(password);
		expect(row?.value).not.toContain(password);

		expect(engine.deploys.length).toBe(before + 1);
		expect(engine.deploys.at(-1)).toMatchObject({
			serviceId: created.id,
			trigger: { type: "manual" },
		});
		const trail = await owner.caller.audit.list({
			action: "service.create",
			resourceId: created.id,
		});
		expect(trail.items).toHaveLength(1);
	});

	it.each([
		["mysql", ["MYSQL_ROOT_PASSWORD", "MYSQL_PASSWORD"], 3306],
		["mariadb", ["MARIADB_ROOT_PASSWORD", "MARIADB_PASSWORD"], 3306],
		["mongo", ["MONGO_INITDB_ROOT_PASSWORD"], 27017],
		["redis", ["REDIS_PASSWORD"], 6379],
	] as const)(
		"creates %s with its own secrets named after the service",
		async (engineName, envNames, port) => {
			const name = `db-${engineName}`;
			const created = await create({ engine: engineName, name });
			expect(created.port).toBe(port);
			const svc = await owner.caller.service.get({ id: created.id });
			expect(svc.spec.secretEnv.map((s) => s.name).sort()).toEqual([...envNames].sort());
			for (const ref of svc.spec.secretEnv)
				expect(ref.secretName.startsWith(`${name}-`)).toBe(true);
			const names = (await secretRows(envId)).map((r) => r.name);
			for (const ref of svc.spec.secretEnv) expect(names).toContain(ref.secretName);
		},
	);

	it("honours size presets, explicit overrides and the chosen version", async () => {
		const small = await owner.caller.service.get({
			id: (await create({ name: "sized-small", size: "small" })).id,
		});
		const large = await owner.caller.service.get({
			id: (await create({ name: "sized-large", size: "large", version: "16" })).id,
		});
		const custom = await owner.caller.service.get({
			id: (await create({ name: "sized-custom", volumeGiB: 7, memoryMiB: 768 })).id,
		});
		expect(small.spec.volumes[0]?.sizeGiB).toBe(5);
		expect(large.spec.volumes[0]?.sizeGiB).toBe(100);
		expect(large.spec.resources.memoryMiB).toBe(4096);
		expect(large.spec.database?.version).toBe("16");
		expect(custom.spec.volumes[0]?.sizeGiB).toBe(7);
		expect(custom.spec.resources.memoryMiB).toBe(768);
	});

	it("raises MySQL and MongoDB above the Small preset and leaves the other engines alone", async () => {
		const memory = async (
			engine: "mysql" | "mongo" | "postgres" | "mariadb" | "redis",
			size?: "small" | "large",
		) =>
			(
				await owner.caller.service.get({
					id: (await create({ engine, name: `mem-${engine}-${size ?? "small"}`, size })).id,
				})
			).spec.resources.memoryMiB;
		expect(await memory("mysql", "small")).toBe(1024);
		expect(await memory("mongo", "small")).toBe(1024);
		expect(await memory("postgres", "small")).toBe(512);
		expect(await memory("mariadb", "small")).toBe(512);
		expect(await memory("redis", "small")).toBe(512);
		// A larger preset is never lowered, and a number the operator types is taken as it is.
		expect(await memory("mysql", "large")).toBe(4096);
		const typed = await owner.caller.service.get({
			id: (await create({ engine: "mysql", name: "mem-mysql-typed", memoryMiB: 768 })).id,
		});
		expect(typed.spec.resources.memoryMiB).toBe(768);
	});

	it("rejects bad input and a failed create leaves no secrets behind", async () => {
		const secretsBefore = (await secretRows(envId)).length;
		expect(await codeOf(() => create({ name: "Not A Slug" }))).toBe("BAD_REQUEST");
		expect(await codeOf(() => create({ name: "bad-version", version: "1.2.3" }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() => create({ name: "root-user", engine: "mysql", username: "root" })),
		).toBe("BAD_REQUEST");
		expect(await codeOf(() => create({ name: "bad-db", databaseName: "1; drop" }))).toBe(
			"BAD_REQUEST",
		);
		expect(await codeOf(() => create({ name: "orders" }))).toBe("CONFLICT");
		expect((await secretRows(envId)).length).toBe(secretsBefore);
	});

	it("keeps the created database when queueing the deployment fails, and says so", async () => {
		engine.rejectDeploy = new AppError("AGENT_OFFLINE", "The node is offline.");
		try {
			const created = await create({ name: "no-deploy" });
			expect(created.deploymentId).toBeNull();
			expect(created.deployError).toBe("The node is offline.");
			expect((await owner.caller.service.get({ id: created.id })).kind).toBe("database");
		} finally {
			engine.rejectDeploy = null;
		}
	});

	it("shows host, port, user and database with the password masked", async () => {
		const id =
			(await owner.caller.database.list({})).items.find((d) => d.name === "orders")?.id ?? "";
		const c = await viewer.caller.database.connection({ id });
		expect(c).toMatchObject({
			engine: "postgres",
			host: "orders",
			port: 5432,
			username: "app",
			databaseName: "orders",
			passwordSecret: "orders-password",
			connectionString: "postgresql://app:********@orders:5432/orders",
		});
		const [row] = await h.db.db.select().from(secret).where(eq(secret.name, "orders-password"));
		expect(JSON.stringify(c)).not.toContain(plain(row as never));
	});

	it("reveals the password only with secret:reveal, audits it, and formats every engine", async () => {
		const items = (await owner.caller.database.list({ limit: 200 })).items;
		const pgId = items.find((d) => d.name === "orders")?.id ?? "";
		expect(await codeOf(() => developer.caller.database.revealConnection({ id: pgId }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => viewer.caller.database.revealConnection({ id: pgId }))).toBe(
			"FORBIDDEN",
		);

		const revealed = await admin.caller.database.revealConnection({ id: pgId });
		const [row] = await h.db.db
			.select()
			.from(secret)
			.where(and(eq(secret.environmentId, envId), eq(secret.name, "orders-password")));
		const password = plain(row as never);
		expect(revealed.password).toBe(password);
		expect(revealed.rootPassword).toBeNull();
		expect(revealed.connectionString).toBe(`postgresql://app:${password}@orders:5432/orders`);

		const trail = await owner.caller.audit.list({ action: "secret.reveal", resourceId: pgId });
		expect(trail.items).toHaveLength(1);
		expect(trail.items[0]).toMatchObject({ resourceType: "service", resourceName: "orders" });
		expect(JSON.stringify(trail.items)).not.toContain(password);

		const my = await admin.caller.database.revealConnection({
			id: items.find((d) => d.name === "db-mysql")?.id ?? "",
		});
		expect(my.connectionString).toMatch(/^mysql:\/\/app:[A-Za-z0-9]{32}@db-mysql:3306\/db_mysql$/);
		expect(my.rootPassword).toMatch(/^[A-Za-z0-9]{32}$/);
		expect(my.rootPassword).not.toBe(my.password);
		const mongo = await admin.caller.database.revealConnection({
			id: items.find((d) => d.name === "db-mongo")?.id ?? "",
		});
		expect(mongo.connectionString).toMatch(
			/^mongodb:\/\/app:[A-Za-z0-9]{32}@db-mongo:27017\/db_mongo\?authSource=admin$/,
		);
		const redis = await admin.caller.database.revealConnection({
			id: items.find((d) => d.name === "db-redis")?.id ?? "",
		});
		expect(redis.connectionString).toMatch(/^redis:\/\/default:[A-Za-z0-9]{32}@db-redis:6379$/);
		expect(redis.username).toBe("default");
	});

	it("tells Redis clients to log in as the default user, in the panel, the list and every link part", async () => {
		const items = (await owner.caller.database.list({ limit: 200 })).items;
		const redis = items.find((d) => d.name === "db-redis");
		expect(redis?.username).toBe("default");
		const c = await viewer.caller.database.connection({ id: redis?.id ?? "" });
		expect(c.username).toBe("default");
		expect(c.connectionString).toBe("redis://default:********@db-redis:6379");
		const pg = await viewer.caller.database.connection({
			id: items.find((d) => d.name === "orders")?.id ?? "",
		});
		expect(pg.username).toBe("app");

		const links = (["url", "username", "password", "database", "host", "port"] as const).map(
			(part) => ({ env: `CACHE_${part.toUpperCase()}`, service: "db-redis", part }),
		);
		const resolved = await resolveDatabaseLinks(h.db.db, h.deps.keyring, orgId, envId, links);
		const [row] = await h.db.db
			.select()
			.from(secret)
			.where(and(eq(secret.environmentId, envId), eq(secret.name, "db-redis-password")));
		const password = plain(row as never);
		expect(resolved.env).toEqual({
			CACHE_URL: `redis://default:${password}@db-redis:6379`,
			CACHE_USERNAME: "default",
			CACHE_PASSWORD: password,
			CACHE_DATABASE: "0",
			CACHE_HOST: "db-redis",
			CACHE_PORT: "6379",
		});
		expect(resolved.sensitive).toEqual([`redis://default:${password}@db-redis:6379`, password]);
	});

	it("lists databases with status, size and last backup, newest first, paginated", async () => {
		const all = await owner.caller.database.list({ limit: 200 });
		expect(all.items.every((d) => d.engine)).toBe(true);
		const orders = all.items.find((d) => d.name === "orders");
		expect(orders).toMatchObject({
			status: "running",
			sizeGiB: 5,
			memoryMiB: 512,
			lastBackup: null,
			lastSuccessfulBackupAt: null,
			environmentName: "Production",
			projectName: "Storefront",
		});
		expect(all.items.find((d) => d.name === "no-deploy")?.status).toBe("not_deployed");

		const first = await owner.caller.database.list({ limit: 2 });
		expect(first.items).toHaveLength(2);
		expect(first.nextCursor).not.toBeNull();
		const second = await owner.caller.database.list({ limit: 2, cursor: first.nextCursor ?? "" });
		expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
		expect(first.items.map((d) => d.id)).not.toEqual(
			expect.arrayContaining(second.items.map((d) => d.id)),
		);
		const scoped = await owner.caller.database.list({ environmentId: otherEnvId });
		expect(scoped.items).toEqual([]);

		engine.outcome = () => "failed";
		try {
			const failed = await create({ name: "will-fail" });
			const status = (await owner.caller.database.list({ limit: 200 })).items.find(
				(d) => d.id === failed.id,
			)?.status;
			expect(status).toBe("failed");
		} finally {
			engine.outcome = () => "succeeded";
		}
	});

	it("does not treat an ordinary service as a database", async () => {
		const app = await owner.caller.service.create({
			environmentId: envId,
			name: "plain-app",
			spec: sampleSpec(nodeId),
		});
		expect(await codeOf(() => owner.caller.database.connection({ id: app.id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => admin.caller.database.revealConnection({ id: app.id }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => owner.caller.database.delete({ id: app.id }))).toBe("NOT_FOUND");
		expect(
			(await owner.caller.database.list({ limit: 200 })).items.map((d) => d.name),
		).not.toContain("plain-app");
	});

	it("enforces the permission matrix, including secret:create for the generated credentials", async () => {
		expect(
			await codeOf(() =>
				viewer.caller.database.create({
					environmentId: envId,
					nodeId,
					engine: "postgres",
					name: "v-db",
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() =>
				developer.caller.database.create({
					environmentId: envId,
					nodeId,
					engine: "postgres",
					name: "dev-db",
				}),
			),
		).toBe("OK");
		expect(await codeOf(() => viewer.caller.database.list({}))).toBe("OK");

		const partial = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["service:create", "service:read"]),
			"partial",
		);
		const secretsBefore = (await secretRows(envId)).length;
		expect(
			await codeOf(() =>
				partial.caller.database.create({
					environmentId: envId,
					nodeId,
					engine: "postgres",
					name: "partial-db",
				}),
			),
		).toBe("FORBIDDEN");
		expect((await secretRows(envId)).length).toBe(secretsBefore);
		expect(
			(await owner.caller.database.list({ limit: 200 })).items.map((d) => d.name),
		).not.toContain("partial-db");
	});

	it("isolates organizations", async () => {
		const id =
			(await owner.caller.database.list({ limit: 200 })).items.find((d) => d.name === "orders")
				?.id ?? "";
		expect((await other.caller.database.list({ limit: 200 })).items).toEqual([]);
		expect(await codeOf(() => other.caller.database.connection({ id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => other.caller.database.revealConnection({ id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => other.caller.database.delete({ id }))).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				other.caller.database.create({
					environmentId: envId,
					nodeId,
					engine: "postgres",
					name: "intrusion",
				}),
			),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				owner.caller.database.create({
					environmentId: otherEnvId,
					nodeId,
					engine: "postgres",
					name: "cross-org",
				}),
			),
		).toBe("NOT_FOUND");
	});

	describe("delete", () => {
		it("tears the workload down and keeps the credentials unless the data is purged", async () => {
			const created = await create({ name: "keep-secrets" });
			const result = await owner.caller.database.delete({ id: created.id });
			expect(result).toMatchObject({ ok: true, removedSecrets: [], teardownError: null });
			expect(engine.teardowns.at(-1)).toEqual({ serviceId: created.id, purgeVolumes: false });
			expect(await h.db.db.select().from(service).where(eq(service.id, created.id))).toHaveLength(
				0,
			);
			expect((await secretRows(envId)).map((r) => r.name)).toContain("keep-secrets-password");
			const trail = await owner.caller.audit.list({
				action: "service.delete",
				resourceId: created.id,
			});
			expect(trail.items[0]?.metadata).toMatchObject({
				kind: "database",
				purgeVolumes: false,
				force: false,
			});
		});

		it("purging needs the name as confirmation and removes the generated secrets", async () => {
			const created = await create({ engine: "mysql", name: "purge-me" });
			expect(
				await codeOf(() => owner.caller.database.delete({ id: created.id, purgeVolumes: true })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.database.delete({ id: created.id, purgeVolumes: true, confirm: "wrong" }),
				),
			).toBe("BAD_REQUEST");
			expect(engine.teardowns.some((t) => t.serviceId === created.id)).toBe(false);

			const result = await owner.caller.database.delete({
				id: created.id,
				purgeVolumes: true,
				confirm: "purge-me",
			});
			expect(result.removedSecrets.sort()).toEqual(["purge-me-password", "purge-me-root-password"]);
			expect(engine.teardowns.at(-1)).toEqual({ serviceId: created.id, purgeVolumes: true });
			expect((await secretRows(envId)).map((r) => r.name)).not.toContain("purge-me-password");
		});

		it("refuses when the node cannot be reached, unless forced, and records the forced outcome", async () => {
			const created = await create({ name: "stuck" });
			engine.rejectTeardown = new AppError("AGENT_OFFLINE", "The node is offline.");
			try {
				expect(await codeOf(() => owner.caller.database.delete({ id: created.id }))).toBe(
					"SERVICE_UNAVAILABLE",
				);
				expect(await h.db.db.select().from(service).where(eq(service.id, created.id))).toHaveLength(
					1,
				);
				const forced = await owner.caller.database.delete({ id: created.id, force: true });
				expect(forced.teardownError).toBe("The node is offline.");
				expect(await h.db.db.select().from(service).where(eq(service.id, created.id))).toHaveLength(
					0,
				);
				const trail = await owner.caller.audit.list({
					action: "service.delete",
					resourceId: created.id,
				});
				expect(trail.items[0]?.metadata).toMatchObject({
					force: true,
					teardownError: "The node is offline.",
				});
			} finally {
				engine.rejectTeardown = null;
			}
		});

		it("requires service:delete and never deletes across organizations", async () => {
			const created = await create({ name: "protected" });
			expect(await codeOf(() => viewer.caller.database.delete({ id: created.id }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => other.caller.database.delete({ id: created.id }))).toBe(
				"NOT_FOUND",
			);
			expect(await h.db.db.select().from(service).where(eq(service.id, created.id))).toHaveLength(
				1,
			);
		});
	});
});
