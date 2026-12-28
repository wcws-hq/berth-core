import { appendAudit, type Database, databaseImport, databaseImportLog, scoped } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type DatabaseEngine,
	IMPORT_PROBE_TIMEOUT_SEC,
	IMPORT_VERIFY_TIMEOUT_SEC,
	type ImportDumpSource,
	type ImportOptions,
	type ImportPhase,
	type ImportSafetyBackup,
	type ImportStage,
	type ImportStatus,
	type ImportVerification,
	type WorkloadRef,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import type { Deps } from "../../deps";
import { createDumpGrant, removeDump, revokeDumpGrant } from "./dump-store";
import { cancelPhase, type PhaseRequest, runPhase } from "./import-node";
import { buildInventory, buildVerification, mismatchCount, parseBackup } from "./import-results";
import {
	type ImportEndpoint,
	type PhasePlan,
	planDumpCheck,
	planDumpDiscard,
	planPhase,
} from "./import-scripts";
import { redactValues } from "./redact";

const log = getLogger("database.import");

/** Output lines kept per import from the start; the rest is counted so a runaway tool cannot fill the table. */
const MAX_LOG_LINES = 5000;
/** Lines kept from the end of an output that was longer than that. */
const LOG_TAIL_LINES = 200;
const LOG_FLUSH_MS = 500;
const WIPE_TIMEOUT_SEC = 300;

const INTERRUPTED_MESSAGE =
	"Interrupted: the control plane restarted or lost the node while this import was running. The target may be partly filled. Check it, and run the import again if needed.";

export type ImportRun = {
	importId: string;
	organizationId: string;
	userId: string;
	userLabel: string | null;
	serviceId: string;
	serviceName: string;
	nodeId: string;
	/** The target workload; the job joins its environment network. */
	ref: WorkloadRef;
	target: { engine: DatabaseEngine; version: string; endpoint: ImportEndpoint };
	source:
		| {
				kind: "server";
				engine: DatabaseEngine;
				version: string;
				endpoint: ImportEndpoint;
				allowPrivate: boolean;
		  }
		/** An uploaded dump file, stored on the control plane under `dumpId` until this import has read it. */
		| { kind: "dump"; dumpId: string; file: ImportDumpSource };
	options: ImportOptions;
};

/** What a running import looks like from outside: enough to cancel it and to stop it on shutdown. */
type Handle = {
	controller: AbortController;
	nodeId: string;
	jobId: string | null;
	canceled: boolean;
	stopping: boolean;
	finished: Promise<void>;
};

const active = new Map<string, Handle>();

class ImportFailure extends Error {}
class ImportCanceled extends Error {}

/* ---------------------------------------------------------------------- log */

/**
 * Collects output lines and writes them in batches, so a chatty tool costs a few inserts a second, not one per line.
 * The first `MAX_LOG_LINES` are kept. Of everything after that only the last `LOG_TAIL_LINES` are, because the end of
 * the output is where a failing tool says why and where the import says how it ended.
 */
class LogSink {
	private buffer: string[] = [];
	private kept = 0;
	private dropped = 0;
	private tail: string[] = [];
	private timer: NodeJS.Timeout | undefined;
	private chain: Promise<void> = Promise.resolve();

	constructor(
		private readonly db: Database,
		private readonly organizationId: string,
		private readonly importId: string,
	) {}

	push(line: string): void {
		if (this.kept >= MAX_LOG_LINES) {
			this.dropped++;
			this.tail.push(line);
			if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
			return;
		}
		this.kept++;
		this.buffer.push(line);
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			this.drain();
		}, LOG_FLUSH_MS);
	}

	private drain(): void {
		const lines = this.buffer;
		if (lines.length === 0) return;
		this.buffer = [];
		this.chain = this.chain
			.then(() =>
				this.db.insert(databaseImportLog).values(
					lines.map((line) => ({
						organizationId: this.organizationId,
						importId: this.importId,
						line,
					})),
				),
			)
			.then(() => undefined)
			.catch((err: unknown) => {
				log.error({ err, importId: this.importId }, "could not store import log lines");
			});
	}

	async close(): Promise<void> {
		clearTimeout(this.timer);
		this.timer = undefined;
		const leftOut = this.dropped - this.tail.length;
		if (leftOut > 0) this.buffer.push(`[${leftOut} lines of output were not kept here]`);
		this.buffer.push(...this.tail);
		this.drain();
		await this.chain;
	}
}

/* ------------------------------------------------------------------- phases */

const PHASE_LABEL: Partial<Record<ImportPhase, string>> = {
	check: "Checking the dump file",
	backup: "The safety backup of the target",
	wipe: "Emptying the target",
	import: "The copy",
	verify: "The verification",
};

type RunDeps = Pick<Deps, "db" | "config">;

type Progress = {
	run: ImportRun;
	handle: Handle;
	sink: LogSink;
	deps: RunDeps;
	update: (patch: Partial<typeof databaseImport.$inferInsert>) => Promise<unknown>;
	state: {
		backup: ImportSafetyBackup | null;
		wiped: boolean;
		/** True once the copy has started, so the target may hold part of the data. */
		reachedImport: boolean;
		/** True while the node holds the dump file in a volume that no phase has been told to remove yet. */
		dumpStaged: boolean;
	};
};

/** Runs one phase and turns anything but a clean exit into an `ImportFailure` (or `ImportCanceled`). */
async function phase(
	p: Progress,
	name: Exclude<ImportPhase, "detect" | "probe" | "discard">,
	plan: PhasePlan,
	timeoutSec: number,
	dump?: PhaseRequest["dump"],
): Promise<{ results: string[]; volume: string | null }> {
	const { run, handle } = p;
	if (handle.canceled) throw new ImportCanceled();
	handle.jobId = `${run.importId}-${name}`;
	const label = PHASE_LABEL[name] ?? name;
	try {
		const result = await runPhase({
			nodeId: run.nodeId,
			jobId: handle.jobId,
			ref: run.ref,
			phase: name,
			plan,
			timeoutSec,
			...(run.source.kind === "server"
				? { source: { host: run.source.endpoint.host, allowPrivate: run.source.allowPrivate } }
				: {}),
			...(dump ? { dump } : {}),
			onLog: (line) => p.sink.push(line),
			signal: handle.controller.signal,
		});
		if (result.canceled || handle.canceled) throw new ImportCanceled();
		if (result.timedOut) {
			throw new ImportFailure(
				`${label} did not finish within ${formatDuration(timeoutSec)} and was stopped.`,
			);
		}
		if (result.exitCode !== 0) {
			throw new ImportFailure(
				`${label} failed (exit code ${result.exitCode}). The log above shows why.`,
			);
		}
		return { results: result.results, volume: result.volume };
	} catch (err) {
		if (err instanceof ImportFailure || err instanceof ImportCanceled) throw err;
		if (handle.canceled) throw new ImportCanceled();
		if (handle.stopping) throw new ImportFailure(INTERRUPTED_MESSAGE);
		const reason = err instanceof AppError ? err.message : "The node could not be reached.";
		throw new ImportFailure(`${label} could not run: ${reason}`);
	}
}

function formatDuration(sec: number): string {
	if (sec % 3600 === 0) return `${sec / 3600} hour${sec === 3600 ? "" : "s"}`;
	if (sec % 60 === 0) return `${sec / 60} minutes`;
	return `${sec} seconds`;
}

async function setStage(p: Progress, stage: ImportStage, line: string): Promise<void> {
	p.sink.push(line);
	await p.update({ stage });
}

/** What the operator needs to know about the target after a failure or a cancel, once it may have been changed. */
function targetNote(p: Progress): string {
	const parts: string[] = [];
	if (p.state.wiped) parts.push("The target had been emptied first.");
	else if (p.state.reachedImport) parts.push("The target may hold part of the data.");
	if (p.state.backup) {
		parts.push(
			`Its safety backup is in the volume ${p.state.backup.volume} on the node, file ${p.state.backup.path}.`,
		);
	}
	return parts.join(" ");
}

function withTargetNote(p: Progress, err: unknown): unknown {
	if (!(err instanceof ImportFailure)) return err;
	return new ImportFailure(`${err.message} ${targetNote(p)}`.trim());
}

/**
 * Brings the dump file to the node and proves it readable, before anything in the target is changed. The node checks
 * size and digest while it downloads; the job then reads the file with the tool that will restore it. On success the
 * file stays in its volume for the copy.
 */
async function stageDump(
	p: Progress,
	source: Extract<ImportRun["source"], { kind: "dump" }>,
): Promise<void> {
	const { run } = p;
	await setStage(p, "check", "Bringing the dump file to the server and checking it.");
	const fetch = await createDumpGrant(p.deps.db, p.deps.config, {
		dumpId: source.dumpId,
		nodeId: run.nodeId,
	}).catch((err: unknown) => {
		throw err instanceof AppError ? new ImportFailure(err.message) : err;
	});
	try {
		const plan = planDumpCheck({
			engine: run.target.engine,
			version: run.target.version,
			format: source.file.format,
		});
		await phase(p, "check", plan, run.options.timeoutSec, {
			volumeId: run.importId,
			fetch,
			keep: true,
		});
		p.state.dumpStaged = true;
	} finally {
		await revokeDumpGrant(p.deps.db, source.dumpId);
	}
}

/** Asks the node to remove a dump volume that the copy never got to read. Best effort: a prune of the node removes it too. */
async function discardDump(p: Progress): Promise<void> {
	const { run } = p;
	try {
		await runPhase({
			nodeId: run.nodeId,
			jobId: `${run.importId}-discard`,
			ref: run.ref,
			phase: "discard",
			plan: planDumpDiscard({ engine: run.target.engine, version: run.target.version }),
			timeoutSec: IMPORT_PROBE_TIMEOUT_SEC,
			dump: { volumeId: run.importId, keep: false },
		});
	} catch (err) {
		log.warn({ err, importId: run.importId }, "could not remove the dump volume on the node");
	}
}

async function runStages(p: Progress): Promise<ImportVerification | null> {
	const { run } = p;
	const { options } = run;
	const fromDump = run.source.kind === "dump";
	const planFor = (name: "backup" | "wipe" | "import" | "verify") =>
		planPhase(name, {
			engine: run.target.engine,
			version: run.target.version,
			source: run.source.kind === "dump" ? { dump: run.source.file.format } : run.source.endpoint,
			target: run.target.endpoint,
		});

	if (run.source.kind === "dump") await stageDump(p, run.source);

	if (options.wipe && options.safetyBackup) {
		await setStage(p, "backup", "Backing up the target before anything is changed.");
		const done = await phase(p, "backup", planFor("backup"), options.timeoutSec);
		const found = parseBackup(done.results);
		const volume = done.volume;
		if (!found || volume === null) {
			throw new ImportFailure("The safety backup could not be confirmed, so nothing was changed.");
		}
		p.state.backup = { nodeId: run.nodeId, volume, path: found.path };
		await p.update({ safetyBackup: p.state.backup });
		p.sink.push(
			`Safety backup written: ${found.path} (${found.sizeBytes} bytes) in volume ${volume}.`,
		);
	}
	if (options.wipe) {
		await setStage(p, "wipe", "Emptying the target database.");
		// From here on the target may have lost data, even if the wipe itself fails halfway.
		p.state.wiped = true;
		try {
			await phase(p, "wipe", planFor("wipe"), WIPE_TIMEOUT_SEC);
		} catch (err) {
			throw withTargetNote(p, err);
		}
	}
	await setStage(p, "import", fromDump ? "Loading the dump file." : "Copying the data.");
	p.state.reachedImport = true;
	// The node removes the dump volume when this phase ends, however it ends.
	p.state.dumpStaged = false;
	try {
		await phase(
			p,
			"import",
			planFor("import"),
			options.timeoutSec,
			fromDump ? { volumeId: run.importId, keep: false } : undefined,
		);
	} catch (err) {
		throw withTargetNote(p, err);
	}
	await setStage(
		p,
		"verify",
		fromDump ? "Counting what arrived in the target." : "Comparing the source and the target.",
	);
	try {
		const { results } = await phase(p, "verify", planFor("verify"), IMPORT_VERIFY_TIMEOUT_SEC);
		const verification = fromDump
			? buildInventory(run.target.engine, results)
			: buildVerification(run.target.engine, results);
		if (!verification) p.sink.push("The verification returned no counts.");
		return verification;
	} catch (err) {
		if (err instanceof ImportCanceled) throw err;
		// The data is in; only the comparison failed to run. The import itself still succeeded.
		p.sink.push(
			`The verification did not run: ${err instanceof Error ? err.message : "unknown error"}`,
		);
		return null;
	}
}

/* ------------------------------------------------------------------- runner */

async function finish(
	p: Progress,
	status: ImportStatus,
	error: string | null,
	verification: ImportVerification | null,
	startedAt: number,
): Promise<void> {
	const { run } = p;
	const finishedAt = new Date();
	await p.update({ status, stage: "done", error, verification, finishedAt });
	await appendAudit(p.deps.db, {
		organizationId: run.organizationId,
		actorType: "user",
		actorId: run.userId,
		actorLabel: run.userLabel,
		action: "database.import_finish",
		resourceType: "service",
		resourceId: run.serviceId,
		resourceName: run.serviceName,
		metadata: {
			importId: run.importId,
			status,
			...(run.source.kind === "dump"
				? { sourceEngine: run.target.engine, sourceDump: run.source.file }
				: {
						sourceEngine: run.source.engine,
						sourceHost: run.source.endpoint.host,
						sourcePort: run.source.endpoint.port,
						sourceDatabase: run.source.endpoint.database,
					}),
			options: run.options,
			durationMs: finishedAt.getTime() - startedAt,
			safetyBackup: p.state.backup !== null,
			counts: verification
				? {
						objects: verification.objectLabel,
						source: verification.sourceObjects,
						target: verification.targetObjects,
						mismatches: mismatchCount(verification),
					}
				: null,
			...(error ? { error } : {}),
		},
	});
}

/**
 * After a dump import has recorded its end: the node gives up a dump volume the copy never read, and a dump that was
 * imported is removed from the control plane. A dump whose import failed or was canceled stays until it expires, so
 * the import can be tried again without another upload.
 */
async function settleDump(
	p: Progress,
	source: Extract<ImportRun["source"], { kind: "dump" }>,
	status: ImportStatus,
): Promise<void> {
	const { run, deps } = p;
	if (p.state.dumpStaged && !p.handle.stopping) await discardDump(p);
	if (status !== "succeeded") return;
	if (!(await removeDump(deps.db, deps.config, source.dumpId))) return;
	await appendAudit(deps.db, {
		organizationId: run.organizationId,
		actorType: "system",
		actorLabel: "database-import",
		action: "database.dump_delete",
		resourceType: "service",
		resourceId: run.serviceId,
		resourceName: run.serviceName,
		metadata: { dumpId: source.dumpId, reason: "imported", importId: run.importId },
	});
}

async function execute(deps: RunDeps, run: ImportRun, handle: Handle): Promise<void> {
	const startedAt = Date.now();
	const repo = scoped(deps.db, run.organizationId);
	const p: Progress = {
		run,
		handle,
		deps,
		sink: new LogSink(deps.db, run.organizationId, run.importId),
		update: (patch) => repo.update(databaseImport, patch, eq(databaseImport.id, run.importId)),
		state: { backup: null, wiped: false, reachedImport: false, dumpStaged: false },
	};
	let status: ImportStatus = "failed";
	let error: string | null = null;
	let verification: ImportVerification | null = null;
	try {
		verification = await runStages(p);
		status = "succeeded";
	} catch (err) {
		if (err instanceof ImportCanceled) {
			status = "canceled";
			error = `Canceled. ${targetNote(p)}`.trim();
		} else if (err instanceof ImportFailure) {
			error = err.message;
		} else {
			log.error({ err, importId: run.importId }, "the import failed unexpectedly");
			error = "The import failed unexpectedly. Check the control plane log.";
		}
	}
	error =
		error === null
			? null
			: redactValues(error, run.source.kind === "server" ? [run.source.endpoint.password] : []);
	p.sink.push(error === null ? "The import finished." : error);
	await p.sink.close();
	try {
		await finish(p, status, error, verification, startedAt);
		if (run.source.kind === "dump") await settleDump(p, run.source, status);
	} catch (err) {
		log.error({ err, importId: run.importId }, "could not record the end of an import");
	}
}

/**
 * Runs an import in the background of this process. The row was inserted by the caller. The source password lives
 * in `run` for as long as the import runs, in memory only; a restart loses it, which is why a restart fails the
 * import (see `failInterruptedImports`) instead of resuming it.
 */
export function startRun(deps: RunDeps, run: ImportRun): void {
	const handle: Handle = {
		controller: new AbortController(),
		nodeId: run.nodeId,
		jobId: null,
		canceled: false,
		stopping: false,
		finished: Promise.resolve(),
	};
	active.set(run.importId, handle);
	handle.finished = execute(deps, run, handle)
		.catch((err: unknown) => log.error({ err, importId: run.importId }, "import runner failed"))
		.finally(() => active.delete(run.importId));
}

/** Stops a running import: kills the container on the node and ends the wait. False when none runs here. */
export async function cancelRun(importId: string): Promise<boolean> {
	const handle = active.get(importId);
	if (!handle) return false;
	handle.canceled = true;
	if (handle.jobId) await cancelPhase(handle.nodeId, handle.jobId);
	handle.controller.abort();
	return true;
}

/** The control plane is stopping: end every import here and wait until each one has recorded its end. */
export async function stopRuns(): Promise<void> {
	const handles = [...active.values()];
	for (const h of handles) {
		h.stopping = true;
		h.controller.abort();
	}
	await Promise.all(handles.map((h) => h.finished));
}

/**
 * Imports that were running when the previous process died. Nobody executes them any more (the source password
 * was in that process's memory only), and how far the node got is unknown, so they end `failed` with a reason.
 */
export async function failInterruptedImports(db: Database): Promise<number> {
	const orphans = (
		await db.select().from(databaseImport).where(eq(databaseImport.status, "running"))
	).filter((r) => !active.has(r.id));
	let failed = 0;
	for (const row of orphans) {
		const finishedAt = new Date();
		const updated = await db
			.update(databaseImport)
			.set({ status: "failed", stage: "done", error: INTERRUPTED_MESSAGE, finishedAt })
			.where(eq(databaseImport.id, row.id))
			.returning({ id: databaseImport.id });
		if (updated.length === 0) continue;
		failed++;
		await db.insert(databaseImportLog).values({
			organizationId: row.organizationId,
			importId: row.id,
			line: INTERRUPTED_MESSAGE,
		});
		await appendAudit(db, {
			organizationId: row.organizationId,
			actorType: "system",
			action: "database.import_finish",
			resourceType: "service",
			resourceId: row.serviceId,
			metadata: {
				importId: row.id,
				status: "failed",
				sourceEngine: row.sourceEngine,
				...(row.sourceDump
					? { sourceDump: row.sourceDump }
					: {
							sourceHost: row.sourceHost,
							sourcePort: row.sourcePort,
							sourceDatabase: row.sourceDatabase,
						}),
				options: row.options,
				durationMs: finishedAt.getTime() - row.startedAt.getTime(),
				safetyBackup: row.safetyBackup !== null,
				counts: null,
				error: INTERRUPTED_MESSAGE,
			},
		});
	}
	return failed;
}
