import { auditLog, secret, service } from "@wcws/db";
import { AppError, type DatabaseEngine, type Op } from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	codeOf,
	createHarness,
	type Harness,
	listProcedures,
	sampleSpec,
} from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { passwordChangeCommand } from "./engine-commands";

type ExecOp = Extract<Op, { kind: "workload.exec" }>;

const ok = { exitCode: 0, outputTail: "", truncated: false, timedOut: false, durationMs: 4 };

describe("database password change", () => {
	let h: Harness;
	let hub: FakeHub;
	let engine: RecordingEngine;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let readOnlyRole: Actor;
	let other: Actor;
	let orgId: string;
	let envId: string;
	let otherEnvId: string;
	let nodeId: string;
	let counter = 0;

	const plain = (row: { id: string; value: string }) =>
		h.deps.keyring.decrypt(row.value as never, `secret.value:${row.id}`);
	const stored = async (environmentId: string, name: string) => {
		const [row] = await h.db.db
			.select()
			.from(secret)
			.where(and(eq(secret.environmentId, environmentId), eq(secret.name, name)));
		if (!row) throw new Error(`secret ${name} is missing`);
		return plain(row);
	};
	const execs = (): ExecOp[] =>
		hub.calls.flatMap((c) => (c.op.kind === "workload.exec" ? [c.op] : []));
	const rotations = () =>
		h.db.db.select().from(auditLog).where(eq(auditLog.action, "database.password_rotate"));
	const create = async (engineName: DatabaseEngine = "postgres", environmentId = envId) => {
		const name = `db-${++counter}`;
		const created = await owner.caller.database.create({
			environmentId,
			nodeId,
			engine: engineName,
			name,
		});
		// Creating a database queues its first deployment; what the tests count starts after it.
		engine.deploys.length = 0;
		return { id: created.id, name, engine: engineName };
	};

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Rotations");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		readOnlyRole = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["secret:update", "service:read"], "secret-only"),
			"secretonly",
		);
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		otherEnvId = (await owner.caller.environment.create({ projectId: project.id, name: "Staging" }))
			.id;
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		hub = new FakeHub();
		// Rate limits are not under test here; the suite rotates more often than a person would in a minute.
		vi.spyOn(h.deps.limiter, "hit").mockReturnValue({ ok: true });
		hub.setOnline(nodeId);
		installHub(hub);
		engine = new RecordingEngine(h.db.db);
		setDeployEngine(engine);
	});
	afterAll(async () => {
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	afterEach(() => {
		hub.calls.length = 0;
		engine.deploys.length = 0;
		engine.rejectDeploy = null;
		engine.outcome = () => "succeeded";
		hub.setOnline(nodeId);
		hub.handle("workload.exec", () => ok);
	});

	it("changes the password inside the database first, then stores it, and never exposes a value", async () => {
		const db = await create("postgres");
		const before = await stored(envId, `${db.name}-password`);
		let storedDuringChange = "";
		hub.handle("workload.exec", async () => {
			storedDuringChange = await stored(envId, `${db.name}-password`);
			return ok;
		});

		const result = await owner.caller.database.rotatePassword({ id: db.id });

		const [call] = execs();
		expect(call).toMatchObject({
			kind: "workload.exec",
			ref: { workloadId: db.id, name: db.name },
		});
		// The store still held the old value while the database changed.
		expect(storedDuringChange).toBe(before);
		const after = await stored(envId, `${db.name}-password`);
		expect(after).toMatch(/^[A-Za-z0-9]{32}$/);
		expect(after).not.toBe(before);
		expect(call?.env?.NEW_PASSWORD).toBe(after);
		expect(call?.env?.OLD_PASSWORD).toBe(before);
		expect(result).toEqual({
			engine: "postgres",
			secretNames: [`${db.name}-password`],
			redeploy: { state: "not_needed" },
		});
		// Postgres reads no password variable after its first start, so it is not restarted.
		expect(engine.deploys).toHaveLength(0);

		const [entry] = await rotations();
		expect(entry?.metadata).toMatchObject({
			engine: "postgres",
			secretNames: [`${db.name}-password`],
		});
		const everywhere = JSON.stringify([result, entry, call?.command]);
		expect(everywhere).not.toContain(before);
		expect(everywhere).not.toContain(after);
	});

	it("keeps passwords out of the command line for every engine", async () => {
		for (const engineName of ["postgres", "mysql", "mariadb", "mongo", "redis"] as const) {
			const command = passwordChangeCommand(engineName).join(" ");
			expect(command).toContain(engineName === "redis" ? "$NEW_PASSWORD" : "NEW_PASSWORD");
			expect(command).not.toMatch(/[A-Za-z0-9]{32}/);
		}
		expect(passwordChangeCommand("postgres").join("\n")).toContain(
			"\\getenv new_password NEW_PASSWORD",
		);
		expect(passwordChangeCommand("mongo").join(" ")).toContain("process.env.NEW_PASSWORD");
		expect(passwordChangeCommand("redis").join(" ")).toContain("CONFIG SET requirepass");
	});

	it("changes the app user and root in one statement for mysql and redeploys so the environment matches", async () => {
		const db = await create("mysql");
		const oldPassword = await stored(envId, `${db.name}-password`);
		const oldRoot = await stored(envId, `${db.name}-root-password`);
		const result = await owner.caller.database.rotatePassword({ id: db.id });
		const [call] = execs();
		expect(call?.command.join(" ")).toContain("ALTER USER IF EXISTS");
		expect(call?.env).toMatchObject({ OLD_ROOT_PASSWORD: oldRoot, OLD_PASSWORD: oldPassword });
		const newPassword = await stored(envId, `${db.name}-password`);
		const newRoot = await stored(envId, `${db.name}-root-password`);
		expect(call?.env).toMatchObject({ NEW_PASSWORD: newPassword, NEW_ROOT_PASSWORD: newRoot });
		expect(newRoot).not.toBe(oldRoot);
		expect(newPassword).not.toBe(oldPassword);
		expect(call?.command.join(" ")).not.toContain(newPassword);
		expect(call?.command.join(" ")).not.toContain(newRoot);
		expect(result.secretNames.sort()).toEqual(
			[`${db.name}-password`, `${db.name}-root-password`].sort(),
		);
		expect(result.redeploy).toMatchObject({ state: "queued" });
		expect(engine.deploys).toEqual([
			{ serviceId: db.id, trigger: { type: "manual", userId: owner.userId } },
		]);
	});

	it("uses the engine's own mechanism for mariadb, mongo and redis, and redeploys them", async () => {
		const expected: Record<string, string> = {
			mariadb: "exec mariadb",
			mongo: "changeUserPassword",
			redis: "CONFIG SET requirepass",
		};
		for (const engineName of ["mariadb", "mongo", "redis"] as const) {
			const db = await create(engineName);
			hub.calls.length = 0;
			engine.deploys.length = 0;
			const result = await owner.caller.database.rotatePassword({ id: db.id });
			expect(execs()[0]?.command.join(" ")).toContain(expected[engineName] ?? "");
			expect(result.redeploy.state).toBe("queued");
			expect(engine.deploys).toHaveLength(1);
		}
	});

	it("reports a failed redeploy without undoing the change", async () => {
		const db = await create("redis");
		const before = await stored(envId, `${db.name}-password`);
		engine.rejectDeploy = new AppError("CONFLICT", "A deployment is in progress");
		const result = await owner.caller.database.rotatePassword({ id: db.id });
		expect(result.redeploy).toEqual({ state: "failed", error: "A deployment is in progress" });
		expect(await stored(envId, `${db.name}-password`)).not.toBe(before);
	});

	it("leaves the stored secret alone when the database refuses, and keeps the value out of the error", async () => {
		const db = await create("postgres");
		const before = await stored(envId, `${db.name}-password`);
		const audits = (await rotations()).length;
		hub.handle("workload.exec", (_node, op) => {
			const leaked = op.kind === "workload.exec" ? (op.env?.NEW_PASSWORD ?? "") : "";
			return {
				...ok,
				exitCode: 3,
				outputTail: `ERROR:  syntax error at or near "${leaked}"\nLINE 1: ALTER USER app PASSWORD '${leaked}'`,
			};
		});
		const failure = await owner.caller.database.rotatePassword({ id: db.id }).catch((e) => e);
		expect(failure).toMatchObject({ message: expect.stringContaining("did not accept") });
		expect(failure.message).toContain("stored password is unchanged");
		expect(await stored(envId, `${db.name}-password`)).toBe(before);
		expect((await rotations()).length).toBe(audits);
		const sent = execs()[0]?.env?.NEW_PASSWORD ?? "";
		expect(sent).toHaveLength(32);
		expect(failure.message).not.toContain(sent);
		expect(failure.message).toContain("[redacted]");
	});

	it("treats a timeout inside the database as a refusal", async () => {
		const db = await create("postgres");
		const before = await stored(envId, `${db.name}-password`);
		hub.handle("workload.exec", () => ({ ...ok, exitCode: 124, timedOut: true }));
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: db.id }))).toBe(
			"BAD_GATEWAY",
		);
		expect(await stored(envId, `${db.name}-password`)).toBe(before);
	});

	it("leaves the stored secret alone when the server cannot be reached or answers nonsense", async () => {
		const db = await create("postgres");
		const before = await stored(envId, `${db.name}-password`);
		hub.handle("workload.exec", () => {
			throw new AppError("AGENT_OFFLINE", "The node is offline.");
		});
		const failure = await owner.caller.database.rotatePassword({ id: db.id }).catch((e) => e);
		expect(failure.message).toContain("The password was not changed");
		hub.handle("workload.exec", () => ({ unexpected: true }));
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: db.id }))).toBe(
			"BAD_GATEWAY",
		);
		expect(await stored(envId, `${db.name}-password`)).toBe(before);
	});

	it("does not call the server at all when it is offline, the database is stopped or a deployment runs", async () => {
		const db = await create("postgres");
		hub.setOnline(nodeId, false);
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: db.id }))).toBe(
			"CONFLICT",
		);
		hub.setOnline(nodeId);
		await h.db.db.update(service).set({ desiredState: "stopped" }).where(eq(service.id, db.id));
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: db.id }))).toBe(
			"CONFLICT",
		);
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, db.id));

		engine.outcome = () => "deploying";
		const busy = await create("postgres");
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: busy.id }))).toBe(
			"CONFLICT",
		);
		expect(execs()).toHaveLength(0);
	});

	describe("when the secret store fails after the database changed", () => {
		const failFirst = (count: number) =>
			h.db.db.execute(
				sql.raw(`
				create sequence if not exists rotation_failures;
				select setval('rotation_failures', 1, false);
				create or replace function rotation_fail() returns trigger language plpgsql as $$
				begin
					if nextval('rotation_failures') <= ${count} then
						raise exception 'simulated store failure';
					end if;
					return new;
				end $$;
				drop trigger if exists rotation_fail on secret;
				create trigger rotation_fail before update on secret for each row execute function rotation_fail();
			`),
			);
		const heal = () => h.db.db.execute(sql.raw("drop trigger if exists rotation_fail on secret"));

		it("tries again and stores the value when a later attempt works", async () => {
			const db = await create("postgres");
			const before = await stored(envId, `${db.name}-password`);
			await failFirst(2);
			try {
				await owner.caller.database.rotatePassword({ id: db.id });
			} finally {
				await heal();
			}
			expect(await stored(envId, `${db.name}-password`)).not.toBe(before);
			expect(execs()).toHaveLength(1);
		});

		it("fails loudly after three attempts, naming the secret and no value", async () => {
			const db = await create("postgres");
			const before = await stored(envId, `${db.name}-password`);
			const audits = (await rotations()).length;
			await failFirst(10);
			let failure: AppError | undefined;
			try {
				await owner.caller.database.rotatePassword({ id: db.id });
			} catch (e) {
				failure = e as AppError;
			} finally {
				await heal();
			}
			const sent = execs()[0]?.env?.NEW_PASSWORD ?? "";
			expect(failure?.message).toContain("changed inside the database");
			expect(failure?.message).toContain(`${db.name}-password`);
			expect(failure?.message).not.toContain(sent);
			expect(failure?.message).not.toContain(before);
			expect(await stored(envId, `${db.name}-password`)).toBe(before);
			expect((await rotations()).length).toBe(audits);
		});
	});

	it("declares a rate limit on the procedure", () => {
		const meta = listProcedures().find((p) => p.path === "database.rotatePassword")?.meta;
		expect(meta?.rateLimit).toMatchObject({ name: "database.rotatePassword" });
	});

	it("needs both secret:update and service:update", async () => {
		const db = await create("postgres");
		expect(await codeOf(() => viewer.caller.database.rotatePassword({ id: db.id }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => readOnlyRole.caller.database.rotatePassword({ id: db.id }))).toBe(
			"FORBIDDEN",
		);
		expect(execs()).toHaveLength(0);
		await developer.caller.database.rotatePassword({ id: db.id });
		expect(execs()).toHaveLength(1);
	});

	it("answers NOT_FOUND for another organization's database and for an app", async () => {
		const db = await create("postgres");
		expect(await codeOf(() => other.caller.database.rotatePassword({ id: db.id }))).toBe(
			"NOT_FOUND",
		);
		const app = await owner.caller.service.create({
			environmentId: envId,
			name: `app-${++counter}`,
			spec: sampleSpec(nodeId),
		});
		expect(await codeOf(() => owner.caller.database.rotatePassword({ id: app.id }))).toBe(
			"NOT_FOUND",
		);
	});

	describe("linked apps", () => {
		it("lists apps of the same environment that link to the database, and no others", async () => {
			const db = await create("postgres");
			const linked = await owner.caller.service.create({
				environmentId: envId,
				name: `linked-${++counter}`,
				spec: sampleSpec(nodeId, {
					databaseLinks: [{ env: "DATABASE_URL", service: db.name, part: "url" }],
				}),
			});
			await owner.caller.service.create({
				environmentId: envId,
				name: `plain-${++counter}`,
				spec: sampleSpec(nodeId),
			});
			// Same name in another environment: a link there points at that environment's own database.
			const twin = await create("postgres", otherEnvId).catch(() => null);
			expect(twin).not.toBeNull();
			const apps = await owner.caller.database.linkedApps({ id: db.id });
			expect(apps.map((a) => a.id)).toEqual([linked.id]);
			expect(apps[0]).toMatchObject({ name: linked.name, projectId: expect.any(String) });
			expect(await owner.caller.database.linkedApps({ id: twin?.id ?? "" })).toEqual([]);
			expect(await codeOf(() => other.caller.database.linkedApps({ id: db.id }))).toBe("NOT_FOUND");
		});
	});
});
