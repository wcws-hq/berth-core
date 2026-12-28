import {
	type CheckStreaks,
	type Database,
	node,
	service,
	type Tx,
	uptimeCheck,
	uptimeIncident,
	uptimeMaintenance,
	uptimeResult,
} from "@wcws/db";
import {
	AppError,
	CheckConfigSchema,
	canonicalize,
	isMetadataAddress,
	MAX_UPTIME_CHECKS_PER_ORG,
	newId,
	type PublicState,
	packDays,
	UPTIME_INTERVAL_DEFAULT_SEC,
	UPTIME_INTERVAL_MAX_SEC,
	UPTIME_INTERVAL_MIN_SEC,
	UPTIME_RETRIES_DEFAULT,
	UPTIME_RETRIES_MAX,
	UPTIME_TIMEOUT_DEFAULT_SEC,
	UPTIME_TIMEOUT_MAX_SEC,
	UPTIME_TLS_CRITICAL_DEFAULT_DAYS,
	UPTIME_TLS_WARN_DEFAULT_DAYS,
	UPTIME_VANTAGES,
	type UptimeState,
} from "@wcws/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { assertSafeUrlSyntax } from "../../safe-fetch";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { dayState, uptimePercent } from "./math";
import { type ProbeTarget, probeTarget } from "./runner";
import { runtimeOf } from "./runtime";
import { EMPTY_STREAKS } from "./state";
import { bucketsSince, DAY_MS, dailyBuckets, latencySince, recentSamples } from "./stats";

const Id = z.string().min(1).max(64);

/** The editable fields of a check, without defaults (the update input is built from them). */
const FIELD_SHAPE = {
	name: z.string().trim().min(1).max(80),
	vantage: z.enum(UPTIME_VANTAGES),
	nodeId: Id.nullable(),
	serviceId: Id.nullable(),
	config: CheckConfigSchema,
	intervalSec: z.number().int().min(UPTIME_INTERVAL_MIN_SEC).max(UPTIME_INTERVAL_MAX_SEC),
	timeoutSec: z.number().int().min(1).max(UPTIME_TIMEOUT_MAX_SEC),
	retries: z.number().int().min(0).max(UPTIME_RETRIES_MAX),
	/** An answer slower than this is slow; three in a row make the check degraded. Null turns it off. */
	latencyThresholdMs: z.number().int().min(50).max(60_000).nullable(),
	tlsWarnDays: z.number().int().min(1).max(365),
	tlsCriticalDays: z.number().int().min(0).max(365),
	enabled: z.boolean(),
};

/** What a new check takes, with the defaults a new one gets. */
const CheckFieldsSchema = z.object({
	...FIELD_SHAPE,
	vantage: FIELD_SHAPE.vantage.default("control-plane"),
	nodeId: FIELD_SHAPE.nodeId.default(null),
	serviceId: FIELD_SHAPE.serviceId.default(null),
	intervalSec: FIELD_SHAPE.intervalSec.default(UPTIME_INTERVAL_DEFAULT_SEC),
	timeoutSec: FIELD_SHAPE.timeoutSec.default(UPTIME_TIMEOUT_DEFAULT_SEC),
	retries: FIELD_SHAPE.retries.default(UPTIME_RETRIES_DEFAULT),
	latencyThresholdMs: FIELD_SHAPE.latencyThresholdMs.default(null),
	tlsWarnDays: FIELD_SHAPE.tlsWarnDays.default(UPTIME_TLS_WARN_DEFAULT_DAYS),
	tlsCriticalDays: FIELD_SHAPE.tlsCriticalDays.default(UPTIME_TLS_CRITICAL_DEFAULT_DAYS),
	enabled: FIELD_SHAPE.enabled.default(true),
});
export type CheckFields = z.infer<typeof CheckFieldsSchema>;

const crossFieldIssues = (c: CheckFields): { path: string; message: string }[] => {
	const issues: { path: string; message: string }[] = [];
	if (c.timeoutSec > c.intervalSec) {
		issues.push({ path: "timeoutSec", message: "The timeout cannot be longer than the interval." });
	}
	if (c.tlsCriticalDays >= c.tlsWarnDays) {
		issues.push({
			path: "tlsCriticalDays",
			message: "The critical threshold must be lower than the warning threshold.",
		});
	}
	if (c.vantage === "node" && c.nodeId === null && c.serviceId === null) {
		issues.push({ path: "nodeId", message: "Choose the node the check runs from." });
	}
	return issues;
};

export const CheckCreateInput = CheckFieldsSchema.superRefine((c, ctx) => {
	for (const i of crossFieldIssues(c))
		ctx.addIssue({ code: "custom", path: [i.path], message: i.message });
});
export type CheckCreateInput = z.infer<typeof CheckCreateInput>;

/** Every field optional and without defaults, so an omitted field keeps its stored value; the merge is validated as a whole. */
export const CheckUpdateInput = z.object({ id: Id, ...FIELD_SHAPE }).partial({
	name: true,
	vantage: true,
	nodeId: true,
	serviceId: true,
	config: true,
	intervalSec: true,
	timeoutSec: true,
	retries: true,
	latencyThresholdMs: true,
	tlsWarnDays: true,
	tlsCriticalDays: true,
	enabled: true,
});

type CheckRow = typeof uptimeCheck.$inferSelect;

/* ------------------------------------------------------------------ DTO */

const STALE_FACTOR = 3;
const STALE_SLACK_MS = 60_000;

/** No answer lately: the check is paused, or its node cannot be reached, or the scheduler is not running. */
const isStale = (c: CheckRow, nowMs: number): boolean =>
	c.lastCheckedAt === null ||
	nowMs - c.lastCheckedAt.getTime() > c.intervalSec * 1000 * STALE_FACTOR + STALE_SLACK_MS;

export type DisplayState = UptimeState | "maintenance" | "paused";

/** What a member sees: the confirmed state, unless the check is paused or inside a maintenance window. */
const displayStateOf = (c: CheckRow, inMaintenance: boolean): DisplayState =>
	!c.enabled ? "paused" : inMaintenance ? "maintenance" : c.state;

/** What anyone reading a status page sees. Stale answers are not shown as good news. */
export function publicStateOf(c: CheckRow, inMaintenance: boolean, nowMs: number): PublicState {
	if (inMaintenance) return "maintenance";
	if (!c.enabled || isStale(c, nowMs)) return "unknown";
	if (c.state === "down") return "outage";
	if (c.state === "degraded") return "degraded";
	return c.state === "up" ? "operational" : "unknown";
}

const SPARK_POINTS = 30;
const BAR_DAYS = 90;

/** Ids of the checks a maintenance window covers right now. */
export async function checksInMaintenance(
	db: Database,
	organizationId: string,
	checkIds: readonly string[],
	nowMs: number,
): Promise<Set<string>> {
	if (checkIds.length === 0) return new Set();
	const at = new Date(nowMs).toISOString();
	const windows = await db
		.select({ checkIds: uptimeMaintenance.checkIds })
		.from(uptimeMaintenance)
		.where(
			and(
				eq(uptimeMaintenance.organizationId, organizationId),
				sql`${uptimeMaintenance.startsAt} <= ${at}::timestamptz`,
				sql`${uptimeMaintenance.endsAt} > ${at}::timestamptz`,
			),
		);
	const covered = new Set(windows.flatMap((w) => w.checkIds));
	return new Set(checkIds.filter((id) => covered.has(id)));
}

async function toCheckDtos(ctx: OrgContext, rows: CheckRow[]) {
	if (rows.length === 0) return [];
	const db = ctx.deps.db;
	const nowMs = Date.now();
	const ids = rows.map((r) => r.id);
	const serviceIds = [...new Set(rows.flatMap((r) => (r.serviceId ? [r.serviceId] : [])))];
	const nodeIds = [...new Set(rows.flatMap((r) => (r.nodeId ? [r.nodeId] : [])))];
	const [services, nodes, maint, b1, b7, b30, b90, bar, latency, samples] = await Promise.all([
		serviceIds.length === 0
			? []
			: db
					.select({ id: service.id, name: service.name })
					.from(service)
					.where(and(eq(service.organizationId, ctx.org.orgId), inArray(service.id, serviceIds))),
		nodeIds.length === 0
			? []
			: db
					.select({ id: node.id, name: node.name })
					.from(node)
					.where(and(eq(node.organizationId, ctx.org.orgId), inArray(node.id, nodeIds))),
		checksInMaintenance(db, ctx.org.orgId, ids, nowMs),
		bucketsSince(db, ids, nowMs - DAY_MS, nowMs),
		bucketsSince(db, ids, nowMs - 7 * DAY_MS, nowMs),
		bucketsSince(db, ids, nowMs - 30 * DAY_MS, nowMs),
		bucketsSince(db, ids, nowMs - 90 * DAY_MS, nowMs),
		dailyBuckets(db, ids, BAR_DAYS, nowMs),
		latencySince(db, ids, nowMs - DAY_MS),
		recentSamples(db, ids, nowMs, SPARK_POINTS),
	]);
	const serviceName = new Map(services.map((s) => [s.id, s.name]));
	const nodeName = new Map(nodes.map((n) => [n.id, n.name]));
	const pct = (m: typeof b1, id: string) => {
		const bucket = m.get(id);
		return bucket ? uptimePercent(bucket) : null;
	};
	return rows.map((r) => {
		const perDay = bar.byCheck.get(r.id);
		return {
			id: r.id,
			name: r.name,
			type: r.type,
			vantage: r.vantage,
			nodeId: r.nodeId,
			nodeName: r.nodeId ? (nodeName.get(r.nodeId) ?? null) : null,
			serviceId: r.serviceId,
			serviceName: r.serviceId ? (serviceName.get(r.serviceId) ?? null) : null,
			config: r.config,
			intervalSec: r.intervalSec,
			timeoutSec: r.timeoutSec,
			retries: r.retries,
			latencyThresholdMs: r.latencyThresholdMs,
			tlsWarnDays: r.tlsWarnDays,
			tlsCriticalDays: r.tlsCriticalDays,
			enabled: r.enabled,
			state: r.state,
			displayState: displayStateOf(r, maint.has(r.id)),
			/** A failure was seen and is being confirmed, or a recovery is. */
			confirming: r.streaks.fail > 0 && r.state !== "down",
			stale: r.enabled && isStale(r, nowMs),
			stateSince: r.stateSince ? iso(r.stateSince) : null,
			lastCheckedAt: r.lastCheckedAt ? iso(r.lastCheckedAt) : null,
			lastLatencyMs: r.lastLatencyMs,
			lastStatusCode: r.lastStatusCode,
			lastTlsDaysLeft: r.lastTlsDaysLeft,
			lastError: r.lastError,
			nextRunAt: iso(r.nextRunAt),
			createdAt: iso(r.createdAt),
			updatedAt: iso(r.updatedAt),
			uptime: { d1: pct(b1, r.id), d7: pct(b7, r.id), d30: pct(b30, r.id), d90: pct(b90, r.id) },
			latency: latency.get(r.id) ?? { p50: null, p95: null },
			samples: (samples.get(r.id) ?? []).map((s) => ({
				at: new Date(s.at).toISOString(),
				latencyMs: s.latencyMs,
				ok: s.ok,
			})),
			bar: packDays(
				bar.days.map((date) => {
					const bucket = perDay?.get(date);
					return bucket
						? { date, state: dayState(bucket), uptime: uptimePercent(bucket) }
						: { date, state: "unknown" as const, uptime: null };
				}),
			),
		};
	});
}

/* ------------------------------------------------------------------ validation */

/** What can be refused before the check is stored. The node (or the SSRF guard) refuses the rest when it runs. */
function assertTargetAllowed(c: CheckFields): void {
	const { config } = c;
	if (c.vantage === "control-plane") {
		// Public hosts only: the same guard every control plane fetch passes.
		if (config.type === "http") assertSafeUrlSyntax(new URL(config.url), { allowPlainHttp: true });
		else assertSafeUrlSyntax(new URL(`https://${config.host}`));
		return;
	}
	// From a node, private addresses are the point; cloud metadata addresses are never allowed.
	const host = config.type === "http" ? new URL(config.url).hostname : config.host;
	if (isMetadataAddress(host.replace(/^\[|\]$/g, ""))) {
		throw new AppError("BAD_REQUEST", "Cloud metadata addresses cannot be checked.");
	}
}

async function resolveBinding(
	ctx: OrgContext,
	c: CheckFields,
): Promise<{ nodeId: string | null; serviceId: string | null }> {
	let serviceId: string | null = null;
	let serviceNodeId: string | null = null;
	if (c.serviceId !== null) {
		const svc = found(await ctx.repo.selectOne(service, eq(service.id, c.serviceId)), "Service");
		serviceId = svc.id;
		serviceNodeId = svc.nodeId;
	}
	if (c.vantage === "control-plane") return { nodeId: null, serviceId };
	const nodeId = c.nodeId ?? serviceNodeId;
	if (nodeId === null) throw new AppError("BAD_REQUEST", "Choose the node the check runs from.");
	found(await ctx.repo.selectOne(node, eq(node.id, nodeId)), "Node");
	return { nodeId, serviceId };
}

/** Every id must be a check of this organization; one that is not is reported as missing, never as someone else's. */
export async function assertChecksOwned(
	ctx: OrgContext,
	ids: readonly string[],
	allowEmpty = false,
): Promise<string[]> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) {
		if (allowEmpty) return [];
		throw new AppError("BAD_REQUEST", "Choose at least one check.");
	}
	const rows = await ctx.repo.query(uptimeCheck, { where: [inArray(uptimeCheck.id, unique)] });
	if (rows.length !== unique.length) throw new AppError("NOT_FOUND", "Check not found");
	return unique;
}

async function assertRoomForChecks(ctx: OrgContext, adding: number): Promise<void> {
	const [row] = await ctx.deps.db
		.select({ n: sql<number>`count(*)::int` })
		.from(uptimeCheck)
		.where(eq(uptimeCheck.organizationId, ctx.org.orgId));
	if ((row?.n ?? 0) + adding > MAX_UPTIME_CHECKS_PER_ORG) {
		throw new AppError(
			"POLICY_VIOLATION",
			`An organization can have at most ${MAX_UPTIME_CHECKS_PER_ORG} uptime checks.`,
		);
	}
}

/* ------------------------------------------------------------------ queries */

export async function listChecks(
	ctx: OrgContext,
	input: PageInput & { serviceId?: string | undefined },
) {
	const rows = await ctx.repo.query(uptimeCheck, {
		where: [
			input.serviceId ? eq(uptimeCheck.serviceId, input.serviceId) : undefined,
			keysetBefore(uptimeCheck.createdAt, uptimeCheck.id, input.cursor),
		],
		orderBy: [desc(uptimeCheck.createdAt), desc(uptimeCheck.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: await toCheckDtos(ctx, page.items), nextCursor: page.nextCursor };
}

export async function getCheck(ctx: OrgContext, id: string) {
	const row = found(await ctx.repo.selectOne(uptimeCheck, eq(uptimeCheck.id, id)), "Check");
	return found((await toCheckDtos(ctx, [row]))[0], "Check");
}

export async function listResults(ctx: OrgContext, id: string, limit: number) {
	const check = found(await ctx.repo.selectOne(uptimeCheck, eq(uptimeCheck.id, id)), "Check");
	const rows = await ctx.deps.db
		.select()
		.from(uptimeResult)
		.where(eq(uptimeResult.checkId, check.id))
		.orderBy(desc(uptimeResult.at))
		.limit(limit);
	return rows.map((r) => ({
		id: r.id,
		at: iso(r.at),
		ok: r.ok,
		slow: r.slow,
		maintenance: r.maintenance,
		latencyMs: r.latencyMs,
		statusCode: r.statusCode,
		error: r.error,
		tlsDaysLeft: r.tlsDaysLeft,
	}));
}

/** Counts for the page header: checks by state, and how many incidents are open. */
export async function uptimeSummary(ctx: OrgContext) {
	const rows = await ctx.repo.select(uptimeCheck);
	const nowMs = Date.now();
	const maint = await checksInMaintenance(
		ctx.deps.db,
		ctx.org.orgId,
		rows.map((r) => r.id),
		nowMs,
	);
	const counts = {
		total: rows.length,
		up: 0,
		degraded: 0,
		down: 0,
		unknown: 0,
		maintenance: 0,
		paused: 0,
	};
	for (const r of rows) {
		const s = displayStateOf(r, maint.has(r.id));
		counts[s]++;
	}
	const [open] = await ctx.deps.db
		.select({ n: sql<number>`count(*)::int` })
		.from(uptimeIncident)
		.where(
			and(
				eq(uptimeIncident.organizationId, ctx.org.orgId),
				sql`${uptimeIncident.resolvedAt} is null`,
			),
		);
	return { ...counts, openIncidents: open?.n ?? 0 };
}

/* ------------------------------------------------------------------ mutations */

const auditFields = (c: CheckFields) => ({
	type: c.config.type,
	vantage: c.vantage,
	intervalSec: c.intervalSec,
	retries: c.retries,
	enabled: c.enabled,
	// Only where the check points; paths and keywords stay out of the trail.
	target:
		c.config.type === "http" ? new URL(c.config.url).host : `${c.config.host}:${c.config.port}`,
});

export async function createCheck(ctx: OrgContext, input: CheckCreateInput) {
	assertTargetAllowed(input);
	const binding = await resolveBinding(ctx, input);
	await assertRoomForChecks(ctx, 1);
	const now = new Date();
	const row = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(uptimeCheck, {
			id: newId("upc"),
			serviceId: binding.serviceId,
			nodeId: binding.nodeId,
			name: input.name,
			type: input.config.type,
			vantage: input.vantage,
			config: input.config,
			intervalSec: input.intervalSec,
			timeoutSec: input.timeoutSec,
			retries: input.retries,
			latencyThresholdMs: input.latencyThresholdMs,
			tlsWarnDays: input.tlsWarnDays,
			tlsCriticalDays: input.tlsCriticalDays,
			enabled: input.enabled,
			nextRunAt: now,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "uptime.check_create",
				resourceType: "uptimeCheck",
				resourceId: created.id,
				resourceName: created.name,
				metadata: auditFields(input),
			},
			tx,
		);
		return created;
	});
	return found((await toCheckDtos(ctx, [row]))[0], "Check");
}

const fieldsOf = (r: CheckRow): CheckFields => ({
	name: r.name,
	vantage: r.vantage,
	nodeId: r.nodeId,
	serviceId: r.serviceId,
	config: r.config,
	intervalSec: r.intervalSec,
	timeoutSec: r.timeoutSec,
	retries: r.retries,
	latencyThresholdMs: r.latencyThresholdMs,
	tlsWarnDays: r.tlsWarnDays,
	tlsCriticalDays: r.tlsCriticalDays,
	enabled: r.enabled,
});

/** Resolve the open automatic incident of a check without announcing it (the check was edited, paused or removed). */
async function closeAutoIncident(
	tx: Tx,
	checkId: string,
	at: Date,
	message: string,
): Promise<void> {
	const open = (
		await tx
			.select()
			.from(uptimeIncident)
			.where(
				and(
					eq(uptimeIncident.checkId, checkId),
					eq(uptimeIncident.kind, "auto"),
					sql`${uptimeIncident.resolvedAt} is null`,
				),
			)
			.limit(1)
	)[0];
	if (!open) return;
	await tx
		.update(uptimeIncident)
		.set({
			status: "resolved",
			resolvedAt: at,
			updatedAt: at,
			updates: [...open.updates, { at: at.toISOString(), status: "resolved", message }],
		})
		.where(eq(uptimeIncident.id, open.id));
}

export async function updateCheck(ctx: OrgContext, input: z.infer<typeof CheckUpdateInput>) {
	const existing = found(
		await ctx.repo.selectOne(uptimeCheck, eq(uptimeCheck.id, input.id)),
		"Check",
	);
	const { id: _id, ...patch } = input;
	const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
	const merged = CheckCreateInput.parse({ ...fieldsOf(existing), ...defined });
	assertTargetAllowed(merged);
	const binding = await resolveBinding(ctx, merged);
	const now = new Date();
	const retargeted =
		canonicalize(merged.config) !== canonicalize(existing.config) ||
		merged.vantage !== existing.vantage ||
		binding.nodeId !== existing.nodeId;
	const switchedOn = merged.enabled && !existing.enabled;
	const reset: Partial<
		Pick<
			CheckRow,
			"state" | "streaks" | "stateSince" | "lastError" | "certNotice" | "lastTlsDaysLeft"
		>
	> = retargeted
		? {
				state: "unknown",
				streaks: { ...EMPTY_STREAKS } satisfies CheckStreaks,
				stateSince: null,
				lastError: null,
				certNotice: null,
				lastTlsDaysLeft: null,
			}
		: {};
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			uptimeCheck,
			{
				name: merged.name,
				serviceId: binding.serviceId,
				nodeId: binding.nodeId,
				type: merged.config.type,
				vantage: merged.vantage,
				config: merged.config,
				intervalSec: merged.intervalSec,
				timeoutSec: merged.timeoutSec,
				retries: merged.retries,
				latencyThresholdMs: merged.latencyThresholdMs,
				tlsWarnDays: merged.tlsWarnDays,
				tlsCriticalDays: merged.tlsCriticalDays,
				enabled: merged.enabled,
				...reset,
				...(retargeted || switchedOn ? { nextRunAt: now } : {}),
				updatedAt: now,
			},
			eq(uptimeCheck.id, existing.id),
		);
		if (!updated) throw new AppError("NOT_FOUND", "Check not found");
		if (retargeted) await closeAutoIncident(tx, existing.id, now, "The check was reconfigured.");
		else if (!merged.enabled && existing.enabled) {
			await closeAutoIncident(tx, existing.id, now, "The check was paused.");
		}
		await audit.record(
			ctx,
			{
				action: "uptime.check_update",
				resourceType: "uptimeCheck",
				resourceId: updated.id,
				resourceName: updated.name,
				metadata: { ...auditFields(merged), changed: Object.keys(defined) },
			},
			tx,
		);
		return updated;
	});
	return found((await toCheckDtos(ctx, [row]))[0], "Check");
}

export async function deleteCheck(ctx: OrgContext, id: string) {
	const existing = found(await ctx.repo.selectOne(uptimeCheck, eq(uptimeCheck.id, id)), "Check");
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(uptimeCheck, eq(uptimeCheck.id, existing.id));
		await audit.record(
			ctx,
			{
				action: "uptime.check_delete",
				resourceType: "uptimeCheck",
				resourceId: existing.id,
				resourceName: existing.name,
				metadata: { type: existing.type, vantage: existing.vantage },
			},
			tx,
		);
	});
	return { id: existing.id };
}

/** One check per public domain of a service: https (or http), expecting a 2xx or 3xx answer. Domains that already have one are skipped. */
export async function addChecksFromService(
	ctx: OrgContext,
	input: { serviceId: string; vantage: "control-plane" | "node" },
) {
	const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
	if (svc.spec.exposure === "internal") {
		throw new AppError(
			"BAD_REQUEST",
			"This service is internal and has no public domain to check.",
		);
	}
	const domains = svc.spec.domains.filter((d) => d.wildcard !== true && !d.host.startsWith("*."));
	if (domains.length === 0) {
		throw new AppError(
			"BAD_REQUEST",
			"This service has no domain to check yet. Add a domain first.",
		);
	}
	const existing = await ctx.repo.select(uptimeCheck, eq(uptimeCheck.serviceId, svc.id));
	const known = new Set(existing.flatMap((c) => (c.config.type === "http" ? [c.config.url] : [])));
	const names = new Set((await ctx.repo.select(uptimeCheck)).map((c) => c.name));
	const created: CheckRow[] = [];
	let skipped = 0;
	const wanted = domains.flatMap((d) => {
		const url = `${d.https ? "https" : "http"}://${d.host}${d.path === "/" ? "/" : d.path}`;
		if (known.has(url)) {
			skipped++;
			return [];
		}
		return [{ d, url }];
	});
	await assertRoomForChecks(ctx, wanted.length);
	const now = new Date();
	await ctx.withTx(async (tx, repo) => {
		for (const { d, url } of wanted) {
			const base = `${svc.name} ${d.host}${d.path === "/" ? "" : d.path}`.slice(0, 76);
			let name = base;
			for (let n = 2; names.has(name); n++) name = `${base} (${n})`;
			names.add(name);
			const fields = CheckCreateInput.parse({
				name,
				vantage: input.vantage,
				nodeId: input.vantage === "node" ? svc.nodeId : null,
				serviceId: svc.id,
				config: { type: "http", url, expectStatus: "200-399" },
			});
			assertTargetAllowed(fields);
			const row = await repo.insert(uptimeCheck, {
				id: newId("upc"),
				serviceId: svc.id,
				nodeId: fields.nodeId,
				name: fields.name,
				type: "http",
				vantage: fields.vantage,
				config: fields.config,
				intervalSec: fields.intervalSec,
				timeoutSec: fields.timeoutSec,
				retries: fields.retries,
				latencyThresholdMs: null,
				tlsWarnDays: fields.tlsWarnDays,
				tlsCriticalDays: fields.tlsCriticalDays,
				enabled: true,
				nextRunAt: now,
				createdBy: ctx.user.id,
			});
			created.push(row);
			await audit.record(
				ctx,
				{
					action: "uptime.check_create",
					resourceType: "uptimeCheck",
					resourceId: row.id,
					resourceName: row.name,
					metadata: { ...auditFields(fields), via: "service", serviceId: svc.id },
				},
				tx,
			);
		}
	});
	return { created: await toCheckDtos(ctx, created), skipped };
}

/* ------------------------------------------------------------------ test now */

export const CheckTestInput = z.union([
	z.object({ id: Id }),
	CheckFieldsSchema.pick({
		vantage: true,
		nodeId: true,
		serviceId: true,
		config: true,
		timeoutSec: true,
	}),
]);

/** Run a check once and report the answer. Nothing is stored, no state changes, no event is sent. */
export async function testCheck(ctx: OrgContext, input: z.infer<typeof CheckTestInput>) {
	let target: ProbeTarget;
	if ("id" in input) {
		const row = found(await ctx.repo.selectOne(uptimeCheck, eq(uptimeCheck.id, input.id)), "Check");
		target = {
			organizationId: ctx.org.orgId,
			vantage: row.vantage,
			nodeId: row.nodeId,
			serviceId: row.serviceId,
			config: row.config,
			timeoutSec: row.timeoutSec,
		};
	} else {
		const fields = CheckCreateInput.parse({ name: "test", intervalSec: 3600, ...input });
		assertTargetAllowed(fields);
		const binding = await resolveBinding(ctx, fields);
		target = {
			organizationId: ctx.org.orgId,
			vantage: fields.vantage,
			nodeId: binding.nodeId,
			serviceId: binding.serviceId,
			config: fields.config,
			timeoutSec: fields.timeoutSec,
		};
	}
	const outcome = await probeTarget(runtimeOf(ctx.deps), target);
	return outcome.kind === "result"
		? { available: true as const, result: outcome.result }
		: { available: false as const, reason: outcome.reason };
}
