import {
	type CheckStreaks,
	type Database,
	node,
	service,
	uptimeCheck,
	uptimeIncident,
	uptimeMaintenance,
	uptimeResult,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	type AgentHub,
	AppError,
	type CheckConfig,
	newId,
	type ProbeResult,
	ProbeResultSchema,
	type UptimeState,
} from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { type NotifiableEvent, publishPlatformEvent } from "../../events";
import { getOrgPolicy } from "../settings/service";
import { type ProbeTransport, probeFromControlPlane } from "./probe";
import { certLevel, certNoticeDue, nextCheckState, nextDelaySec, withJitter } from "./state";

const log = getLogger("uptime.runner");

const MAX_ERROR_CHARS = 300;
/** The node gets this long beyond the probe's own timeout to answer. */
const NODE_GRACE_MS = 10_000;

export type UptimeRuntime = {
	db: Database;
	hub: () => AgentHub;
	now: () => Date;
	random: () => number;
	transport: ProbeTransport;
};

export type CheckRow = typeof uptimeCheck.$inferSelect;

/** What asking a target produced. `unavailable` means the question could not be asked (node offline): not an answer. */
export type ProbeOutcome =
	| { kind: "result"; result: ProbeResult }
	| { kind: "unavailable"; reason: string };

const unavailable = (reason: string): ProbeOutcome => ({ kind: "unavailable", reason });

const cleanError = (text: string): string =>
	scrubString(text).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);

export type ProbeTarget = {
	organizationId: string;
	vantage: CheckRow["vantage"];
	nodeId: string | null;
	serviceId: string | null;
	config: CheckConfig;
	timeoutSec: number;
};

/**
 * Ask the target. Control plane probes go through the SSRF guard. A node probe may reach private addresses of that
 * node's own network only for a check bound to a service on that node, or when the organization allows it.
 */
export async function probeTarget(rt: UptimeRuntime, t: ProbeTarget): Promise<ProbeOutcome> {
	if (t.vantage === "control-plane") {
		return {
			kind: "result",
			result: await probeFromControlPlane(t.config, t.timeoutSec, rt.transport),
		};
	}
	if (t.nodeId === null) return unavailable("The check has no node to run on.");
	const row = (
		await rt.db
			.select({ status: node.status, capabilities: node.capabilities })
			.from(node)
			.where(and(eq(node.id, t.nodeId), eq(node.organizationId, t.organizationId)))
			.limit(1)
	)[0];
	if (!row || row.status === "revoked") return unavailable("The node is not available.");
	if (!row.capabilities.includes("probe")) {
		return unavailable("This node's agent cannot run probes yet. Update the agent.");
	}
	const hub = rt.hub();
	if (!hub.isOnline(t.nodeId)) return unavailable("The node is offline.");
	const allowPrivate = await mayProbePrivate(rt.db, t);
	try {
		const data = await hub.call(
			t.nodeId,
			{ kind: "probe.run", target: t.config, timeoutSec: t.timeoutSec, allowPrivate },
			{ timeoutMs: t.timeoutSec * 1000 + NODE_GRACE_MS },
		);
		const parsed = ProbeResultSchema.safeParse(data);
		if (!parsed.success) return unavailable("The node returned an unreadable answer.");
		const { error, ...rest } = parsed.data;
		return {
			kind: "result",
			result: error === undefined ? rest : { ...rest, error: cleanError(error) },
		};
	} catch (e) {
		return unavailable(e instanceof AppError ? e.message : "The node did not answer.");
	}
}

async function mayProbePrivate(db: Database, t: ProbeTarget): Promise<boolean> {
	if ((await getOrgPolicy(db, t.organizationId)).allowPrivateProbes) return true;
	if (t.serviceId === null || t.nodeId === null) return false;
	const svc = (
		await db
			.select({ nodeId: service.nodeId })
			.from(service)
			.where(and(eq(service.id, t.serviceId), eq(service.organizationId, t.organizationId)))
			.limit(1)
	)[0];
	return svc?.nodeId === t.nodeId;
}

export type RecordedRun = {
	check: CheckRow;
	state: UptimeState;
	changed: boolean;
	maintenance: boolean;
	events: NotifiableEvent[];
};

/**
 * Store one answer and everything that follows from it, in one transaction under a lock on the check's row: the
 * result, the new confirmed state, the automatic incident (opened when the check is confirmed down, resolved when it
 * is no longer down) and the certificate notice. Events go to the bus after the commit. While a maintenance window
 * covers the check the answer is kept but nothing is opened, resolved or announced; the first answer after the
 * window brings incident and state back in line.
 */
export async function recordRun(
	rt: UptimeRuntime,
	checkId: string,
	result: ProbeResult,
	at: Date = rt.now(),
): Promise<RecordedRun | null> {
	const recorded = await rt.db.transaction(async (tx) => {
		const check = (
			await tx.select().from(uptimeCheck).where(eq(uptimeCheck.id, checkId)).limit(1).for("update")
		)[0];
		if (!check) return null;

		const slow =
			result.ok && check.latencyThresholdMs !== null && result.latencyMs > check.latencyThresholdMs;
		const covering = await tx
			.select({ id: uptimeMaintenance.id })
			.from(uptimeMaintenance)
			.where(
				and(
					eq(uptimeMaintenance.organizationId, check.organizationId),
					sql`${uptimeMaintenance.startsAt} <= ${at.toISOString()}::timestamptz`,
					sql`${uptimeMaintenance.endsAt} > ${at.toISOString()}::timestamptz`,
					sql`${check.id} = any(${uptimeMaintenance.checkIds})`,
				),
			)
			.limit(1);
		const maintenance = covering.length > 0;

		await tx.insert(uptimeResult).values({
			checkId: check.id,
			at,
			ok: result.ok,
			slow,
			maintenance,
			latencyMs: result.latencyMs,
			statusCode: result.statusCode ?? null,
			error: result.error === undefined ? null : cleanError(result.error),
			tlsDaysLeft: result.tlsDaysLeft ?? null,
		});

		const decision = nextCheckState(
			{ state: check.state, streaks: check.streaks },
			{ ok: result.ok, slow },
			check.retries,
		);
		const events: NotifiableEvent[] = [];
		const base = { organizationId: check.organizationId, at: at.toISOString() };

		if (!maintenance) {
			const open = (
				await tx
					.select()
					.from(uptimeIncident)
					.where(
						and(
							eq(uptimeIncident.checkId, check.id),
							eq(uptimeIncident.kind, "auto"),
							sql`${uptimeIncident.resolvedAt} is null`,
						),
					)
					.limit(1)
			)[0];
			if (decision.state === "down" && !open) {
				await tx.insert(uptimeIncident).values({
					id: newId("upi"),
					organizationId: check.organizationId,
					kind: "auto",
					status: "investigating",
					impact: "down",
					checkId: check.id,
					title: `${check.name} is down`,
					cause: result.error === undefined ? null : cleanError(result.error),
					checkIds: [check.id],
					updates: [{ at: at.toISOString(), status: "investigating", message: "Check failed." }],
					startedAt: at,
				});
				events.push({
					...base,
					kind: "uptime.down",
					checkId: check.id,
					serviceId: check.serviceId,
					detail: result.error ?? null,
				});
			} else if (decision.state !== "down" && open) {
				await tx
					.update(uptimeIncident)
					.set({
						status: "resolved",
						resolvedAt: at,
						updatedAt: at,
						updates: [
							...open.updates,
							{ at: at.toISOString(), status: "resolved", message: "Check recovered." },
						],
					})
					.where(eq(uptimeIncident.id, open.id));
				events.push({
					...base,
					kind: "uptime.up",
					checkId: check.id,
					serviceId: check.serviceId,
					downSec: Math.max(0, Math.round((at.getTime() - open.startedAt.getTime()) / 1000)),
				});
			}
			if (decision.changed && decision.state === "degraded") {
				events.push({
					...base,
					kind: "uptime.degraded",
					checkId: check.id,
					serviceId: check.serviceId,
					detail: `Answered in ${result.latencyMs} ms, over the ${check.latencyThresholdMs} ms limit.`,
				});
			}
		}

		let certNotice = check.certNotice;
		const days = result.tlsDaysLeft ?? null;
		if (days !== null) {
			const level = certLevel(days, check.tlsWarnDays, check.tlsCriticalDays);
			if (level === null) certNotice = null;
			else if (!maintenance && certNoticeDue(level, check.certNotice)) {
				certNotice = level;
				events.push({
					...base,
					kind: "uptime.cert_expiring",
					checkId: check.id,
					serviceId: check.serviceId,
					daysLeft: days,
					level,
				});
			}
		}

		const streaks: CheckStreaks = decision.streaks;
		const delaySec = withJitter(nextDelaySec(check.intervalSec, decision.confirming), rt.random);
		const [updated] = await tx
			.update(uptimeCheck)
			.set({
				state: decision.state,
				streaks,
				stateSince: decision.changed || check.stateSince === null ? at : check.stateSince,
				lastCheckedAt: at,
				lastLatencyMs: result.latencyMs,
				lastStatusCode: result.statusCode ?? null,
				lastTlsDaysLeft: days ?? check.lastTlsDaysLeft,
				lastError: result.ok ? null : result.error === undefined ? null : cleanError(result.error),
				certNotice,
				nextRunAt: new Date(at.getTime() + delaySec * 1000),
				updatedAt: at,
			})
			.where(eq(uptimeCheck.id, check.id))
			.returning();
		if (!updated) return null;
		return {
			check: updated,
			state: decision.state,
			changed: decision.changed,
			maintenance,
			events,
		};
	});
	if (recorded) for (const event of recorded.events) publishPlatformEvent(event);
	return recorded;
}

const inflight = new Set<string>();

/** Probe one check and record the answer. Never rejects; a check already being probed is left alone. */
export async function runCheck(rt: UptimeRuntime, check: CheckRow): Promise<void> {
	if (inflight.has(check.id)) return;
	inflight.add(check.id);
	try {
		const outcome = await probeTarget(rt, check);
		if (outcome.kind === "unavailable") {
			await rt.db
				.update(uptimeCheck)
				.set({ lastError: outcome.reason, updatedAt: rt.now() })
				.where(eq(uptimeCheck.id, check.id));
			return;
		}
		await recordRun(rt, check.id, outcome.result);
	} catch (err) {
		log.error({ err, checkId: check.id }, "running an uptime check failed");
	} finally {
		inflight.delete(check.id);
	}
}
