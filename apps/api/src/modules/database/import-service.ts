import { databaseImport, databaseImportLog, deployment, node } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type DatabaseEngine,
	ID_PREFIX,
	IMPORT_PROBE_TIMEOUT_SEC,
	IMPORT_TIMEOUT_DEFAULT_SEC,
	IMPORT_TIMEOUT_MAX_SEC,
	IMPORT_TIMEOUT_MIN_SEC,
	type ImportCompatibility,
	type ImportDumpSource,
	type ImportOptions,
	importCompatibility,
	newId,
	type WorkloadRef,
} from "@wcws/shared";
import { databaseCatalog, databaseClientImage } from "@wcws/templates";
import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { PENDING_OR_RUNNING } from "../deploy/state";
import { getAgentHub } from "../gateway/hub";
import { getOrgPolicy, toPolicyContext } from "../settings/service";
import { dumpOfService, importRunning } from "./dump-store";
import { runPhase } from "./import-node";
import { parseDetect, parseInfo, type SourceInfo } from "./import-results";
import { cancelRun, type ImportRun, startRun } from "./import-run";
import { type ImportEndpoint, planDetect, planProbe } from "./import-scripts";
import {
	assertSourceAllowed,
	ImportSourceInput,
	type ResolvedSource,
	resolveSource,
} from "./import-source";
import {
	describeConnection,
	describeDatabase,
	loadDatabase,
	passwordSecretNames,
	readSecretValue,
} from "./service";

const log = getLogger("database.import");

const Id = z.string().min(1).max(64);

export const ImportProbeInput = z.object({ id: Id, source: ImportSourceInput });
export type ImportProbeInput = z.infer<typeof ImportProbeInput>;

/** What the operator chooses for any import, wherever the data comes from. */
const RunOptions = {
	/** Drop and recreate everything in the target before the copy. Needs `confirmDatabaseName`. */
	wipe: z.boolean().default(false),
	/** With `wipe`: dump the target first, and wipe only when the dump finished. */
	safetyBackup: z.boolean().default(true),
	/** The name of the target database, typed by the operator, when `wipe` is on. */
	confirmDatabaseName: z.string().max(128).optional(),
	timeoutSec: z
		.number()
		.int()
		.min(IMPORT_TIMEOUT_MIN_SEC)
		.max(IMPORT_TIMEOUT_MAX_SEC)
		.default(IMPORT_TIMEOUT_DEFAULT_SEC),
};

export const ImportStartInput = z.object({ id: Id, source: ImportSourceInput, ...RunOptions });
export type ImportStartInput = z.infer<typeof ImportStartInput>;

/** Starts an import from the dump file that was uploaded for this database; `dumpId` names the file the operator saw. */
export const ImportDumpStartInput = z.object({ id: Id, dumpId: Id, ...RunOptions });
export type ImportDumpStartInput = z.infer<typeof ImportDumpStartInput>;

export const ImportStatusInput = z.object({
	id: Id,
	/** Return only log lines after this id, so a poll carries what is new. */
	afterLogId: z.number().int().min(0).optional(),
});
export type ImportStatusInput = z.infer<typeof ImportStatusInput>;

export const ImportListInput = z.object({
	id: Id,
	limit: z.number().int().min(1).max(50).default(20),
});
export type ImportListInput = z.infer<typeof ImportListInput>;

const LOG_PAGE = 500;
const FAILURE_TAIL_CHARS = 400;

const forbidden = () => new AppError("FORBIDDEN", "You do not have permission to do this");

/* ------------------------------------------------------------------- target */

export type Target = {
	serviceId: string;
	serviceName: string;
	nodeId: string;
	engine: DatabaseEngine;
	version: string;
	databaseName: string;
	ref: WorkloadRef;
	endpoint: ImportEndpoint;
	allowPrivateSources: boolean;
};

/**
 * The managed database an import writes to. It is looked up through the caller's organization, so a database of
 * another organization, or a service that is not a managed database, is "not found". Needs `service:update` on top
 * of the `database:import` the route already required.
 */
export async function loadTarget(ctx: OrgContext, id: string): Promise<Target> {
	if (!ctx.perms.has("service:update")) throw forbidden();
	const { row, connection } = await describeConnection(ctx, id, null);
	const db = describeDatabase(row);
	const nodeId = row.nodeId ?? row.spec.nodeId;
	if (row.desiredState === "stopped") {
		throw new AppError("CONFLICT", "The database is stopped. Start it before you import into it.");
	}
	const password = await readSecretValue(
		ctx.deps.db,
		ctx.deps.keyring,
		ctx.org.orgId,
		row.environmentId,
		passwordSecretNames(row).password,
	);
	const policy = toPolicyContext(await getOrgPolicy(ctx.deps.db, ctx.org.orgId));
	return {
		serviceId: row.id,
		serviceName: row.name,
		nodeId,
		engine: db.engine,
		version: db.version,
		databaseName: db.databaseName,
		ref: workloadRef(await loadServiceContext(ctx.deps.db, row.id)),
		endpoint: {
			host: connection.host,
			port: connection.port,
			username: connection.username,
			password,
			database: db.engine === "redis" ? "0" : db.databaseName,
			tls: "default",
			authSource: db.engine === "mongo" ? "admin" : null,
		},
		allowPrivateSources: policy.allowPrivateImportSources ?? false,
	};
}

function assertNodeOnline(nodeId: string): void {
	if (!getAgentHub().isOnline(nodeId)) {
		throw new AppError("CONFLICT", "The server that runs this database is offline.");
	}
}

/* ------------------------------------------------------------------- probe */

type SourceReport = {
	engine: DatabaseEngine;
	version: string;
	sizeBytes: number;
	objects: number;
	objectLabel: "tables" | "collections" | "keys";
	/** How the engine was found: from the URL scheme, from what the operator chose, or by looking at the port. */
	detectedBy: "url" | "choice" | "port";
};

const OBJECT_LABEL: Record<DatabaseEngine, SourceReport["objectLabel"]> = {
	postgres: "tables",
	mysql: "tables",
	mariadb: "tables",
	mongo: "collections",
	redis: "keys",
};

/** What a failed probe step says, short, from the last lines of the job's output (already without credentials). */
function failureText(tail: readonly string[]): string {
	const text = tail.join(" ").trim().slice(-FAILURE_TAIL_CHARS);
	return text === "" ? "The server did not answer." : text;
}

/**
 * Looks at the source from the target's node: which engine answers (the URL scheme says; failing that, a look at
 * the port), then its version, size and object count with that engine's own client tools. Runs as short jobs on the
 * node, because the control plane may not be able to reach the source at all.
 */
async function inspectSource(
	t: Target,
	resolved: ResolvedSource,
	via: "url" | "choice" | "port",
): Promise<{ info: SourceInfo; report: SourceReport }> {
	const jobBase = newId(ID_PREFIX.importJob);
	const base = {
		nodeId: t.nodeId,
		ref: t.ref,
		timeoutSec: IMPORT_PROBE_TIMEOUT_SEC,
		source: { host: resolved.endpoint.host, allowPrivate: t.allowPrivateSources },
	};
	let engine = resolved.engineHint;
	let detectedBy = via;
	if (engine === null) {
		const detect = await runPhase({
			...base,
			jobId: `${jobBase}-detect`,
			phase: "detect",
			plan: planDetect(resolved.endpoint),
		});
		engine = detect.exitCode === 0 ? parseDetect(detect.results) : null;
		if (engine === null) {
			throw new AppError(
				"BAD_REQUEST",
				`Could not tell what runs on ${resolved.endpoint.host}:${resolved.endpoint.port}. ${failureText(detect.tail)}`,
			);
		}
		detectedBy = "port";
	}
	const probe = await runPhase({
		...base,
		jobId: `${jobBase}-probe`,
		phase: "probe",
		plan: planProbe(engine, resolved.endpoint),
	});
	const info = probe.exitCode === 0 && !probe.timedOut ? parseInfo(probe.results) : null;
	if (info === null) {
		throw new AppError(
			"BAD_REQUEST",
			`The connection test failed. ${probe.timedOut ? "It timed out." : failureText(probe.tail)}`,
		);
	}
	return {
		info,
		report: {
			engine: info.engine,
			version: info.version,
			sizeBytes: info.sizeBytes,
			objects: info.objects,
			objectLabel: OBJECT_LABEL[info.engine],
			detectedBy,
		},
	};
}

function sourceVia(input: ImportProbeInput["source"]): "url" | "choice" {
	return input.url !== undefined ? "url" : "choice";
}

export type ImportProbeResult = {
	source: SourceReport;
	target: { engine: DatabaseEngine; version: string; databaseName: string };
	compatibility: ImportCompatibility;
};

/** The wizard's "Test connection": no row, no change, just what the source is and whether it can go into this target. */
export async function importProbe(
	ctx: OrgContext,
	input: ImportProbeInput,
): Promise<ImportProbeResult> {
	const t = await loadTarget(ctx, input.id);
	const resolved = resolveSource(input.source);
	assertSourceAllowed(resolved.endpoint.host, t.allowPrivateSources);
	assertNodeOnline(t.nodeId);
	const { report } = await inspectSource(t, resolved, sourceVia(input.source));
	return {
		source: report,
		target: { engine: t.engine, version: t.version, databaseName: t.databaseName },
		compatibility: importCompatibility(
			{ engine: report.engine, version: report.version },
			{ engine: t.engine, version: t.version },
		),
	};
}

/* ------------------------------------------------------------------- start */

/** True when the error, or one it wraps, carries this database error code. */
function hasCode(err: unknown, code: string): boolean {
	let current: unknown = err;
	while (typeof current === "object" && current !== null) {
		if ("code" in current && current.code === code) return true;
		current = "cause" in current ? current.cause : null;
	}
	return false;
}

const alreadyRunning = () =>
	new AppError(
		"CONFLICT",
		"An import into this database is already running. Wait for it or cancel it.",
	);

/** Refuses an import from a dump file on a node whose agent cannot fetch one. */
export async function assertDumpCapable(ctx: OrgContext, nodeId: string): Promise<void> {
	const row = await ctx.repo.selectOne(node, eq(node.id, nodeId));
	if (!row?.capabilities.includes("dumpImport")) {
		throw new AppError(
			"BAD_REQUEST",
			"This server's agent is too old to import from a dump file. Update the agent first.",
		);
	}
}

type RunOptionsInput = Pick<ImportStartInput, "wipe" | "confirmDatabaseName">;

/** What every import needs before it may start: the wipe confirmed, tools for the target, and nothing else touching it. */
async function assertReady(ctx: OrgContext, t: Target, input: RunOptionsInput): Promise<void> {
	if (input.wipe && input.confirmDatabaseName !== t.databaseName) {
		throw new AppError(
			"BAD_REQUEST",
			`To empty the target first, type its database name (${t.databaseName}) to confirm.`,
		);
	}
	if (databaseClientImage(t.engine, t.version) === null) {
		throw new AppError(
			"BAD_REQUEST",
			`Berth has no import tools for ${databaseCatalog[t.engine].label} ${t.version}.`,
		);
	}
	if (await importRunning(ctx.deps.db, t.serviceId)) throw alreadyRunning();
	const [busy] = await ctx.deps.db
		.select({ id: deployment.id })
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, t.serviceId),
				inArray(deployment.status, [...PENDING_OR_RUNNING]),
			),
		)
		.limit(1);
	if (busy) {
		throw new AppError(
			"CONFLICT",
			"A deployment is in progress. Wait for it to finish before you import.",
		);
	}
	assertNodeOnline(t.nodeId);
}

/** The columns and audit fields that say where an import's data comes from. */
type SourceRecord =
	| {
			sourceEngine: DatabaseEngine;
			sourceVersion: string;
			sourceHost: string;
			sourcePort: number;
			sourceDatabase: string;
	  }
	| { sourceEngine: DatabaseEngine; sourceDump: ImportDumpSource };

/**
 * Records a checked import and starts it in the background. The row and its audit entry commit together; the partial
 * unique index turns a second import of the same database into a conflict, whatever both callers checked before.
 */
async function launch(
	ctx: OrgContext,
	t: Target,
	input: {
		source: ImportRun["source"];
		record: SourceRecord;
		options: ImportOptions;
		warnings: number;
	},
): Promise<{ id: string }> {
	const { options, record } = input;
	const importId = newId(ID_PREFIX.databaseImport);
	try {
		await ctx.withTx(async (tx, repo) => {
			await repo.insert(databaseImport, {
				id: importId,
				serviceId: t.serviceId,
				status: "running",
				stage: "starting",
				...record,
				options,
				createdBy: ctx.user.id,
			});
			await audit.record(
				ctx,
				{
					action: "database.import_start",
					resourceType: "service",
					resourceId: t.serviceId,
					resourceName: t.serviceName,
					metadata: { importId, ...record, options, warnings: input.warnings },
				},
				tx,
			);
		});
	} catch (err) {
		if (hasCode(err, "23505")) throw alreadyRunning();
		throw err;
	}
	startRun(ctx.deps, {
		importId,
		organizationId: ctx.org.orgId,
		userId: ctx.user.id,
		userLabel: ctx.user.email,
		serviceId: t.serviceId,
		serviceName: t.serviceName,
		nodeId: t.nodeId,
		ref: t.ref,
		target: { engine: t.engine, version: t.version, endpoint: t.endpoint },
		source: input.source,
		options,
	});
	log.info(
		{
			importId,
			serviceId: t.serviceId,
			sourceEngine: record.sourceEngine,
			from: input.source.kind,
		},
		"database import started",
	);
	return { id: importId };
}

export async function importStart(
	ctx: OrgContext,
	input: ImportStartInput,
): Promise<{ id: string }> {
	const t = await loadTarget(ctx, input.id);
	const resolved = resolveSource(input.source);
	assertSourceAllowed(resolved.endpoint.host, t.allowPrivateSources);
	await assertReady(ctx, t, input);

	// The caller's own earlier test is not trusted: the source is looked at again, and the decision is made here.
	const { info, report } = await inspectSource(t, resolved, sourceVia(input.source));
	const compatibility = importCompatibility(
		{ engine: report.engine, version: report.version },
		{ engine: t.engine, version: t.version },
	);
	if (!compatibility.ok) throw new AppError("BAD_REQUEST", compatibility.reason);

	return launch(ctx, t, {
		source: {
			kind: "server",
			engine: info.engine,
			version: info.version,
			endpoint: resolved.endpoint,
			allowPrivate: t.allowPrivateSources,
		},
		record: {
			sourceEngine: info.engine,
			sourceVersion: info.version,
			sourceHost: resolved.endpoint.host,
			sourcePort: resolved.endpoint.port,
			sourceDatabase: resolved.endpoint.database,
		},
		options: {
			wipe: input.wipe,
			safetyBackup: input.wipe && input.safetyBackup,
			timeoutSec: input.timeoutSec,
			tls: resolved.endpoint.tls,
		},
		warnings: compatibility.warnings.length,
	});
}

/**
 * Starts an import from the complete dump file of this database. The file was recognised and matched against the
 * target when its upload ended; here it only has to be the one the operator saw, and still there.
 */
export async function importDumpStart(
	ctx: OrgContext,
	input: ImportDumpStartInput,
): Promise<{ id: string }> {
	const t = await loadTarget(ctx, input.id);
	const dump = await dumpOfService(ctx.deps.db, t.serviceId);
	if (dump?.id !== input.dumpId || dump.status !== "ready" || !dump.format || !dump.sha256) {
		throw new AppError(
			"CONFLICT",
			"That dump file is not available any more. Upload it again before you import.",
		);
	}
	await assertDumpCapable(ctx, t.nodeId);
	await assertReady(ctx, t, input);
	const file: ImportDumpSource = {
		filename: dump.filename,
		format: dump.format,
		sizeBytes: dump.sizeBytes,
		sha256: dump.sha256,
	};
	return launch(ctx, t, {
		source: { kind: "dump", dumpId: dump.id, file },
		record: { sourceEngine: t.engine, sourceDump: file },
		options: {
			wipe: input.wipe,
			safetyBackup: input.wipe && input.safetyBackup,
			timeoutSec: input.timeoutSec,
			tls: "default",
		},
		warnings: 0,
	});
}

/* ------------------------------------------------------------ status, list */

type ImportRow = typeof databaseImport.$inferSelect;

/** Where an import's data came from, for display. The check constraint guarantees the fields of a server import. */
function sourceView(row: ImportRow) {
	if (row.sourceDump) {
		return { kind: "dump" as const, engine: row.sourceEngine, ...row.sourceDump };
	}
	return {
		kind: "server" as const,
		engine: row.sourceEngine,
		version: row.sourceVersion ?? "",
		host: row.sourceHost ?? "",
		port: row.sourcePort ?? 0,
		database: row.sourceDatabase ?? "",
	};
}

function toView(row: ImportRow) {
	const end = row.finishedAt ?? new Date();
	return {
		id: row.id,
		serviceId: row.serviceId,
		status: row.status,
		stage: row.stage,
		source: sourceView(row),
		options: row.options,
		safetyBackup: row.safetyBackup,
		verification: row.verification,
		error: row.error,
		startedAt: iso(row.startedAt),
		finishedAt: row.finishedAt ? iso(row.finishedAt) : null,
		elapsedMs: Math.max(0, end.getTime() - row.startedAt.getTime()),
	};
}

/** One import with its output after `afterLogId`. Never carries a credential: none is stored. */
export async function importStatus(ctx: OrgContext, input: ImportStatusInput) {
	const row = found(
		await ctx.repo.selectOne(databaseImport, eq(databaseImport.id, input.id)),
		"Import",
	);
	const lines = await ctx.repo.query(databaseImportLog, {
		where: [
			eq(databaseImportLog.importId, row.id),
			gt(databaseImportLog.id, input.afterLogId ?? 0),
		],
		orderBy: [asc(databaseImportLog.id)],
		limit: LOG_PAGE,
	});
	return {
		...toView(row),
		log: lines.map((l) => ({ id: l.id, ts: iso(l.ts), line: l.line })),
	};
}

/** The latest imports into one database, newest first. */
export async function importList(ctx: OrgContext, input: ImportListInput) {
	const row = await loadDatabase(ctx, input.id);
	const rows = await ctx.repo.query(databaseImport, {
		where: [eq(databaseImport.serviceId, row.id)],
		orderBy: [desc(databaseImport.startedAt)],
		limit: input.limit,
	});
	return rows.map(toView);
}

/**
 * Stops a running import: the node kills its container and the import ends `canceled`. If a wipe or the copy had
 * started, the target may be partly changed; the import's error says so and names the safety backup.
 */
export async function importCancel(ctx: OrgContext, input: { id: string }) {
	if (!ctx.perms.has("service:update")) throw forbidden();
	const row = found(
		await ctx.repo.selectOne(databaseImport, eq(databaseImport.id, input.id)),
		"Import",
	);
	if (row.status !== "running") {
		throw new AppError("CONFLICT", "This import is not running.");
	}
	if (!(await cancelRun(row.id))) {
		throw new AppError("CONFLICT", "This import is not running on this control plane any more.");
	}
	return { id: row.id, canceling: true as const };
}
