import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { auditLog, databaseDump, node } from "@wcws/db";
import { type AgentEvent, type Op, OpSchema } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Actor, BASE_URL, codeOf, createHarness, type Harness } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";

type ImportOp = Extract<Op, { kind: "job.import" }>;

const DUMP = Buffer.from(
	"--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version 16.4\n\nCREATE TABLE a (x integer);\n",
);
const done = (over: Record<string, unknown> = {}) => ({
	exitCode: 0,
	timedOut: false,
	canceled: false,
	durationMs: 5,
	results: [] as string[],
	volume: null as string | null,
	...over,
});

describe("database import from a dump file", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let nodeId: string;
	let envId: string;
	let counter = 0;

	const ops = () => hub.calls.flatMap((c) => (c.op.kind === "job.import" ? [c.op] : []));
	const phases = () => ops().map((o) => o.phase);
	const dumpFiles = () => readdir(join(h.dataDir, "dumps")).catch(() => [] as string[]);

	/** A database with a complete dump waiting for it. */
	const withDump = async () => {
		const { id } = await owner.caller.database.create({
			environmentId: envId,
			nodeId,
			engine: "postgres",
			name: `dimp-${++counter}`,
		});
		const opened = await owner.caller.database.importDumpCreate({ id, filename: "shop.sql" });
		const path = new URL(opened.uploadUrl).pathname;
		const headers = { authorization: `Bearer ${opened.token}` };
		const put = await h.app.fetch(
			new Request(`${BASE_URL}${path}?offset=0`, { method: "PUT", body: DUMP, headers }),
		);
		const completed = await h.app.fetch(
			new Request(`${BASE_URL}${path}/complete`, { method: "POST", headers }),
		);
		if (put.status !== 200 || completed.status !== 200) throw new Error("the dump was not stored");
		return { id, dumpId: opened.dump.id };
	};

	const answer = (op: ImportOp, emit: (e: AgentEvent) => void) => {
		emit({ type: "event", event: "job.log", jobId: op.jobId, ts: 1, line: `running ${op.phase}` });
		switch (op.phase) {
			case "backup":
				return done({
					results: ["backup\t/work/safety-backup.dump\t512"],
					volume: `wcws-import-${op.jobId}`,
				});
			case "verify":
				return done({
					results: ["objects\tdst\t2", "count\tdst\tpublic.b\t7", "count\tdst\tpublic.a\t5"],
				});
			default:
				return done();
		}
	};
	/** Every phase succeeds, except those `failing` names. */
	const node_ = (failing: readonly string[] = []) =>
		hub.handle("job.import", (_n, op, ctx) => {
			if (op.kind !== "job.import") return {};
			return failing.includes(op.phase) ? done({ exitCode: 2 }) : answer(op, ctx.emit);
		});
	const finished = (id: string) =>
		vi.waitFor(
			async () => {
				const s = await owner.caller.database.importStatus({ id });
				if (s.status === "running") throw new Error("the import is still running");
				return s;
			},
			{ timeout: 5000, interval: 20 },
		);
	const actionsOf = async (id: string) =>
		(await h.db.db.select().from(auditLog)).filter((a) => a.resourceId === id).map((a) => a.action);

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Dump imports");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		await h.db.db
			.update(node)
			.set({ capabilities: ["dumpImport"] })
			.where(eq(node.id, nodeId));
		const project = await owner.caller.project.create({ name: "Shop" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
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
	});

	it("brings the file to the node and checks it first, loads it, counts the target, then drops the dump", async () => {
		node_();
		const { id, dumpId } = await withDump();
		const { id: importId } = await owner.caller.database.importDumpStart({ id, dumpId });
		const s = await finished(importId);
		expect(s.status).toBe("succeeded");
		expect(phases()).toEqual(["check", "import", "verify"]);

		const [check, load, verify] = ops();
		// The node fetches exactly the stored bytes, with a grant, and keeps them only if the check passes.
		expect(check?.dump).toMatchObject({
			volumeId: importId,
			keep: true,
			fetch: {
				sizeBytes: DUMP.length,
				sha256: createHash("sha256").update(DUMP).digest("hex"),
			},
		});
		expect(load?.dump).toEqual({ volumeId: importId, keep: false });
		expect(verify?.dump).toBeUndefined();
		for (const op of ops()) {
			// No source server exists: nothing to resolve, no source credentials anywhere.
			expect(op.source).toBeUndefined();
			expect(Object.keys(op.env).filter((k) => k.startsWith("SRC_"))).toEqual([]);
			expect(OpSchema.safeParse(op).success).toBe(true);
		}
		expect(Object.keys(check?.env ?? {})).toEqual([]);

		expect(s.source).toMatchObject({ kind: "dump", filename: "shop.sql", format: "sql" });
		expect(s.verification).toMatchObject({
			ok: true,
			sourceObjects: null,
			targetObjects: 2,
			rows: [
				{ name: "public.a", source: null, target: 5, ok: true },
				{ name: "public.b", source: null, target: 7, ok: true },
			],
		});
		expect(s.log.map((l) => l.line)).toContain("running check");

		// Imported: the dump is gone from the control plane, and the audit log says why.
		await vi.waitFor(async () => expect(await actionsOf(id)).toContain("database.dump_delete"));
		expect(await actionsOf(id)).toEqual(
			expect.arrayContaining(["database.import_start", "database.import_finish"]),
		);
		expect(await owner.caller.database.importDump({ id })).toBeNull();
		expect(await dumpFiles()).not.toContain(`${dumpId}.bin`);
	});

	it("changes nothing when the file does not pass the check, and keeps the dump for another try", async () => {
		node_(["check"]);
		const { id, dumpId } = await withDump();
		const { id: importId } = await owner.caller.database.importDumpStart({
			id,
			dumpId,
			wipe: true,
			confirmDatabaseName: (await owner.caller.database.connection({ id })).databaseName,
		});
		const s = await finished(importId);
		expect(s.status).toBe("failed");
		expect(s.error).toContain("Checking the dump file failed");
		// The node removed the volume itself when the check failed: no backup, no wipe, no discard.
		expect(phases()).toEqual(["check"]);
		const [row] = await h.db.db.select().from(databaseDump).where(eq(databaseDump.id, dumpId));
		expect(row).toMatchObject({ status: "ready", grantId: null });

		hub.calls.length = 0;
		node_();
		const again = await owner.caller.database.importDumpStart({ id, dumpId });
		expect((await finished(again.id)).status).toBe("succeeded");
	});

	it("checks the file before the safety backup and the wipe, and has the node drop it when the import stops short", async () => {
		node_();
		const first = await withDump();
		const confirm = async (id: string) => ({
			wipe: true,
			confirmDatabaseName: (await owner.caller.database.connection({ id })).databaseName,
		});
		const ok = await owner.caller.database.importDumpStart({
			...first,
			...(await confirm(first.id)),
		});
		expect((await finished(ok.id)).status).toBe("succeeded");
		expect(phases()).toEqual(["check", "backup", "wipe", "import", "verify"]);

		hub.calls.length = 0;
		node_(["backup"]);
		const second = await withDump();
		const failed = await owner.caller.database.importDumpStart({
			...second,
			...(await confirm(second.id)),
		});
		const s = await finished(failed.id);
		expect(s.status).toBe("failed");
		// Recorded as failed first, then the node is told to drop the file it holds.
		await vi.waitFor(() => expect(phases()).toEqual(["check", "backup", "discard"]));
		expect(ops().at(-1)?.dump).toEqual({ volumeId: failed.id, keep: false });
		expect(await owner.caller.database.importDump({ id: second.id })).toMatchObject({
			status: "ready",
		});
	});

	it("starts only from the complete dump the operator saw, on a node that can fetch it", async () => {
		node_();
		const { id, dumpId } = await withDump();
		expect(
			await codeOf(() => owner.caller.database.importDumpStart({ id, dumpId: "dmp_other" })),
		).toBe("CONFLICT");
		await h.db.db.update(node).set({ capabilities: [] }).where(eq(node.id, nodeId));
		try {
			expect(await codeOf(() => owner.caller.database.importDumpStart({ id, dumpId }))).toBe(
				"BAD_REQUEST",
			);
		} finally {
			await h.db.db
				.update(node)
				.set({ capabilities: ["dumpImport"] })
				.where(eq(node.id, nodeId));
		}
		// An upload that is still in progress is not importable.
		const fresh = await owner.caller.database.importDumpCreate({ id });
		expect(
			await codeOf(() => owner.caller.database.importDumpStart({ id, dumpId: fresh.dump.id })),
		).toBe("CONFLICT");
		expect(phases()).toEqual([]);
	});
});
