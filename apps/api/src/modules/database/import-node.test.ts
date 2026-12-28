import { AppError } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { cancelPhase, runPhase } from "./import-node";
import { type ImportEndpoint, planPhase } from "./import-scripts";

const PASSWORD = "old-server-pw-9f8e7d";
const ref = {
	workloadId: "svc_1",
	orgSlug: "o",
	projectSlug: "p",
	environmentSlug: "e",
	name: "db",
};
const endpoint = (over: Partial<ImportEndpoint> = {}): ImportEndpoint => ({
	host: "old.example.com",
	port: 5432,
	username: "u",
	password: PASSWORD,
	database: "shop",
	tls: "default",
	authSource: null,
	...over,
});
const plan = () =>
	planPhase("import", {
		engine: "postgres",
		version: "17",
		source: endpoint(),
		target: endpoint({ host: "db", password: "target-pw-123456" }),
	});
const base = () => ({
	nodeId: "nod_1",
	jobId: "dbi_x-import",
	ref,
	phase: "import" as const,
	plan: plan(),
	timeoutSec: 60,
});
const done = {
	exitCode: 0,
	timedOut: false,
	canceled: false,
	durationMs: 1,
	results: [],
	volume: null,
};

describe("running a phase on a node", () => {
	let hub: FakeHub;
	beforeEach(() => {
		hub = new FakeHub();
		hub.setOnline("nod_1");
		installHub(hub);
	});
	afterEach(() => installHub(null));

	it("removes every credential from log lines before they leave the control plane", async () => {
		hub.handle("job.import", (_n, op, ctx) => {
			if (op.kind !== "job.import") return {};
			for (const line of [
				`psql: error: password authentication failed (${PASSWORD})`,
				`url postgresql://u:${encodeURIComponent(PASSWORD)}@old.example.com/shop`,
				"target-pw-123456 was refused",
			]) {
				ctx.emit({ type: "event", event: "job.log", jobId: op.jobId, ts: 1, line });
			}
			// An event of another job must never reach this one's log.
			ctx.emit({ type: "event", event: "job.log", jobId: "other", ts: 1, line: "not mine" });
			return done;
		});
		const lines: string[] = [];
		const result = await runPhase({ ...base(), onLog: (l) => lines.push(l) });
		expect(lines).toHaveLength(3);
		expect(lines.join("\n")).not.toContain(PASSWORD);
		expect(lines.join("\n")).not.toContain(encodeURIComponent(PASSWORD));
		expect(lines.join("\n")).not.toContain("target-pw-123456");
		expect(result.tail).toEqual(lines);
	});

	it("sends no credential in the command, only in the environment", async () => {
		hub.handle("job.import", () => done);
		await runPhase(base());
		const op = hub.calls[0]?.op;
		if (op?.kind !== "job.import") throw new Error("expected a job.import call");
		expect(JSON.stringify(op.command)).not.toContain(PASSWORD);
		expect(op.env.SRC_PASSWORD).toBe(PASSWORD);
	});

	it("redacts credentials from an error the node returns", async () => {
		hub.handle("job.import", () => {
			throw new AppError("RUNTIME_ERROR", `pull failed for user with ${PASSWORD}`);
		});
		await expect(runPhase(base())).rejects.toThrow(/pull failed/);
		await expect(runPhase(base())).rejects.not.toThrow(PASSWORD);
	});

	it("refuses an answer it does not understand, and an offline node", async () => {
		hub.handle("job.import", () => ({ nonsense: true }));
		await expect(runPhase(base())).rejects.toThrow(/does not understand/);
		hub.setOnline("nod_1", false);
		await expect(runPhase(base())).rejects.toThrow(/offline/);
	});

	it("asks the node to cancel by job id, and does not throw when it cannot", async () => {
		await cancelPhase("nod_1", "dbi_x-import");
		expect(hub.calls[0]?.op).toEqual({ kind: "job.cancel", jobId: "dbi_x-import" });
		hub.setOnline("nod_1", false);
		await expect(cancelPhase("nod_1", "dbi_x-import")).resolves.toBeUndefined();
	});
});
