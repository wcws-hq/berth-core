import { auditLog, databaseImport, databaseImportLog } from "@wcws/db";
import { type AgentEvent, newId, type Op } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { failInterruptedImports } from "./import-run";

type ImportOp = Extract<Op, { kind: "job.import" }>;

const PASSWORD = "old-server-pw-9f8e7d";
const SOURCE = { url: `postgresql://olduser:${PASSWORD}@93.184.216.34/shop` };
const done = (over: Record<string, unknown> = {}) => ({
	exitCode: 0,
	timedOut: false,
	canceled: false,
	durationMs: 5,
	results: [] as string[],
	volume: null as string | null,
	...over,
});

describe("database import flow", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let developer: Actor;
	let other: Actor;
	let nodeId: string;
	let envId: string;
	let counter = 0;

	const phases = () => hub.calls.flatMap((c) => (c.op.kind === "job.import" ? [c.op.phase] : []));
	const create = async () => {
		const created = await owner.caller.database.create({
			environmentId: envId,
			nodeId,
			engine: "postgres",
			name: `imp-${++counter}`,
		});
		return created.id;
	};
	const answer = (op: ImportOp, emit: (e: AgentEvent) => void) => {
		emit({ type: "event", event: "job.log", jobId: op.jobId, ts: 1, line: `running ${op.phase}` });
		switch (op.phase) {
			case "probe":
				return done({ results: ["info\tpostgres\t16.2\t2048\t2"] });
			case "backup":
				return done({
					results: ["backup\t/work/safety-backup.dump\t512"],
					volume: `wcws-import-${op.jobId}`,
				});
			case "verify":
				return done({
					results: [
						"objects\tsrc\t2",
						"objects\tdst\t2",
						"count\tsrc\tpublic.a\t5",
						"count\tdst\tpublic.a\t5",
						"count\tsrc\tpublic.b\t7",
						"count\tdst\tpublic.b\t6",
					],
				});
			default:
				return done();
		}
	};
	const happy = () =>
		hub.handle("job.import", (_n, op, ctx) =>
			op.kind === "job.import" ? answer(op, ctx.emit) : {},
		);
	const finished = async (id: string) => {
		for (let i = 0; i < 200; i++) {
			const s = await owner.caller.database.importStatus({ id });
			if (s.status !== "running") return s;
			await new Promise((r) => setTimeout(r, 20));
		}
		throw new Error("the import did not finish");
	};

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Imports");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Shop" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		hub = new FakeHub();
		vi.spyOn(h.deps.limiter, "hit").mockReturnValue({ ok: true });
		hub.setOnline(nodeId);
		installHub(hub);
		setDeployEngine(new RecordingEngine(h.db.db));
	});
	afterAll(async () => {
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	afterEach(() => {
		hub.calls.length = 0;
		hub.setOnline(nodeId);
	});

	it("tests a connection from the node and reports the source", async () => {
		happy();
		const id = await create();
		const r = await owner.caller.database.importProbe({ id, source: SOURCE });
		expect(r.source).toMatchObject({ engine: "postgres", version: "16.2", detectedBy: "url" });
		expect(r.compatibility.ok).toBe(true);
		expect(phases()).toEqual(["probe"]);
	});

	it("takes the safety backup before the wipe, then copies and verifies", async () => {
		happy();
		const id = await create();
		const { id: importId } = await owner.caller.database.importStart({
			id,
			source: SOURCE,
			wipe: true,
			confirmDatabaseName: (await owner.caller.database.connection({ id })).databaseName,
		});
		const s = await finished(importId);
		expect(s.status).toBe("succeeded");
		expect(phases()).toEqual(["probe", "backup", "wipe", "import", "verify"]);
		expect(s.safetyBackup).toMatchObject({ path: "/work/safety-backup.dump" });
		expect(s.verification?.ok).toBe(false);
		expect(s.verification?.rows.map((r) => r.ok)).toEqual([true, false]);
		expect(s.log.map((l) => l.line)).toContain("running import");
		const ops = hub.calls.flatMap((c) => (c.op.kind === "job.import" ? [c.op] : []));
		expect(JSON.stringify(ops.map((o) => o.command))).not.toContain(PASSWORD);
		const importOp = ops.find((o) => o.phase === "import");
		expect(Object.values(importOp?.env ?? {})).toContain(PASSWORD);
		// The end is recorded in the audit log right after the status changes, so it is waited for, not assumed.
		const importAudits = async () =>
			(await h.db.db.select().from(auditLog)).filter((a) =>
				a.action.startsWith("database.import_"),
			);
		await vi.waitFor(async () =>
			expect((await importAudits()).map((a) => a.action).sort()).toEqual([
				"database.import_finish",
				"database.import_start",
			]),
		);
		expect(JSON.stringify(await importAudits())).not.toContain(PASSWORD);
		expect(JSON.stringify(s)).not.toContain(PASSWORD);
	});

	it("keeps the start and the end of a very long output, where a failing tool says why", async () => {
		hub.handle("job.import", (_n, op, ctx) => {
			if (op.kind !== "job.import") return {};
			if (op.phase !== "import") return answer(op, ctx.emit);
			for (let i = 0; i < 6000; i++) {
				ctx.emit({ type: "event", event: "job.log", jobId: op.jobId, ts: i, line: `object ${i}` });
			}
			ctx.emit({
				type: "event",
				event: "job.log",
				jobId: op.jobId,
				ts: 6000,
				line: 'ERROR: relation "a" already exists',
			});
			return done({ exitCode: 1 });
		});
		const id = await create();
		const { id: importId } = await owner.caller.database.importStart({ id, source: SOURCE });
		const s = await finished(importId);
		expect(s.status).toBe("failed");
		const lines = (
			await h.db.db
				.select()
				.from(databaseImportLog)
				.where(eq(databaseImportLog.importId, importId))
				.orderBy(databaseImportLog.id)
		).map((l) => l.line);
		expect(lines).toContain("object 0");
		expect(lines).not.toContain("object 5500");
		expect(
			lines.filter((l) => /^\[\d+ lines of output were not kept here\]$/.test(l)),
		).toHaveLength(1);
		// The reason, and how the import ended, are the last things in the log.
		expect(lines).toContain('ERROR: relation "a" already exists');
		expect(lines.at(-1)).toBe(s.error);
	});

	it("does not wipe when the safety backup fails", async () => {
		hub.handle("job.import", (_n, op, ctx) => {
			if (op.kind !== "job.import") return {};
			return op.phase === "backup" ? done({ exitCode: 2 }) : answer(op, ctx.emit);
		});
		const id = await create();
		const { id: importId } = await owner.caller.database.importStart({
			id,
			source: SOURCE,
			wipe: true,
			confirmDatabaseName: (await owner.caller.database.connection({ id })).databaseName,
		});
		const s = await finished(importId);
		expect(s.status).toBe("failed");
		expect(s.error).toContain("safety backup");
		expect(phases()).toEqual(["probe", "backup"]);
	});

	it("needs the database name typed to wipe", async () => {
		happy();
		const id = await create();
		expect(
			await codeOf(() => owner.caller.database.importStart({ id, source: SOURCE, wipe: true })),
		).toBe("BAD_REQUEST");
		expect(phases()).toEqual([]);
	});

	it("runs one import per database and cancels the running one", async () => {
		const gate = Promise.withResolvers<void>();
		let canceled = false;
		hub.handle("job.cancel", () => {
			canceled = true;
			gate.resolve();
			return { canceled: true };
		});
		hub.handle("job.import", async (_n, op, ctx) => {
			if (op.kind !== "job.import") return {};
			if (op.phase !== "import") return answer(op, ctx.emit);
			await gate.promise;
			return done({ exitCode: 137, canceled });
		});
		const id = await create();
		const { id: importId } = await owner.caller.database.importStart({ id, source: SOURCE });
		for (let i = 0; i < 100 && !phases().includes("import"); i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(await codeOf(() => owner.caller.database.importStart({ id, source: SOURCE }))).toBe(
			"CONFLICT",
		);
		await owner.caller.database.importCancel({ id: importId });
		const cancel = hub.calls.find((c) => c.op.kind === "job.cancel");
		expect(cancel?.op).toMatchObject({ kind: "job.cancel", jobId: `${importId}-import` });
		const s = await finished(importId);
		expect(s.status).toBe("canceled");
		expect((await owner.caller.database.importList({ id })).map((r) => r.id)).toContain(importId);
	});

	it("refuses private and metadata sources, foreign targets and missing permission", async () => {
		happy();
		const id = await create();
		const code = (source: { url: string }) =>
			codeOf(() => owner.caller.database.importProbe({ id, source }));
		expect(await code({ url: "postgresql://u:p@10.0.0.5/shop" })).toBe("UNPROCESSABLE_CONTENT");
		expect(await code({ url: "postgresql://u:p@169.254.169.254/shop" })).toBe(
			"UNPROCESSABLE_CONTENT",
		);
		await owner.caller.settings.update({ allowPrivateImportSources: true });
		expect(await code({ url: "postgresql://u:p@169.254.169.254/shop" })).toBe(
			"UNPROCESSABLE_CONTENT",
		);
		expect(
			(
				await owner.caller.database.importProbe({
					id,
					source: { url: "postgresql://u:p@10.0.0.5/shop" },
				})
			).source.engine,
		).toBe("postgres");
		await owner.caller.settings.update({ allowPrivateImportSources: false });
		expect(await codeOf(() => other.caller.database.importProbe({ id, source: SOURCE }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => developer.caller.database.importProbe({ id, source: SOURCE }))).toBe(
			"FORBIDDEN",
		);
	});

	it("marks imports that were running when the process died as failed", async () => {
		const id = await create();
		const importId = newId("dbi");
		const orgId = owner.orgId;
		await h.db.db.insert(databaseImport).values({
			id: importId,
			organizationId: orgId,
			serviceId: id,
			sourceEngine: "postgres",
			sourceVersion: "16",
			sourceHost: "old",
			sourcePort: 5432,
			sourceDatabase: "shop",
			options: { wipe: false, safetyBackup: false, timeoutSec: 3600, tls: "default" },
		});
		expect(await failInterruptedImports(h.db.db)).toBe(1);
		const [row] = await h.db.db
			.select()
			.from(databaseImport)
			.where(eq(databaseImport.id, importId));
		expect(row).toMatchObject({ status: "failed", stage: "done" });
		expect(row?.error).toContain("Interrupted");
	});
});
