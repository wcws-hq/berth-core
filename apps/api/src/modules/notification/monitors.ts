import { type Database, notificationChannel, notificationRule, service } from "@wcws/db";
import type { WorkloadPhase } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import type { NotifiableEvent, SignalEvent } from "../../events";

type MetricsSignal = Extract<SignalEvent, { kind: "node.metrics" }>;
type StatusSignal = Extract<SignalEvent, { kind: "workload.status" }>;
type Publish = (event: NotifiableEvent) => void;

const METRICS = ["cpu", "memory", "disk"] as const;
type Metric = (typeof METRICS)[number];
/** After a metric has fired it re-arms only once it has dropped this many points under the limit. */
const REARM_MARGIN = 5;

type ThresholdRule = {
	id: string;
	limits: Record<Metric, number | null>;
	minutes: number;
};

type MetricState = { overSince: number | null; fired: boolean };

export type ThresholdOptions = {
	now: () => number;
	/** How long the rules of an organization are cached; edits take effect within this time. */
	ruleCacheMs: number;
};

/**
 * Watches node heartbeats against the limits of the rules that subscribe to `node.resource_threshold`. A metric
 * has to stay over its limit for the rule's number of minutes before one event fires; it then stays quiet until
 * the metric has recovered (limit minus a margin), so a node hovering around the limit does not repeat itself.
 */
export class ThresholdMonitor {
	private readonly cache = new Map<string, { at: number; rules: ThresholdRule[] }>();
	private readonly state = new Map<string, MetricState>();

	constructor(
		private readonly db: Database,
		private readonly publish: Publish,
		private readonly opts: ThresholdOptions,
	) {}

	async observe(signal: MetricsSignal): Promise<void> {
		const now = this.opts.now();
		const rules = await this.rulesFor(signal.organizationId, now);
		const values: Record<Metric, number | null> = {
			cpu: signal.cpuPercent,
			memory: signal.memoryPercent,
			disk: signal.diskPercent,
		};
		for (const rule of rules) {
			for (const metric of METRICS) {
				const limit = rule.limits[metric];
				const value = values[metric];
				if (limit === null || value === null) continue;
				this.evaluate(signal, rule, metric, limit, value, now);
			}
		}
	}

	private evaluate(
		signal: MetricsSignal,
		rule: ThresholdRule,
		metric: Metric,
		limit: number,
		value: number,
		now: number,
	): void {
		const key = `${rule.id}:${signal.nodeId}:${metric}`;
		const state = this.state.get(key) ?? { overSince: null, fired: false };
		this.state.set(key, state);
		if (value > limit) {
			state.overSince ??= now;
			if (!state.fired && now - state.overSince >= rule.minutes * 60_000) {
				state.fired = true;
				this.publish({
					kind: "node.resource_threshold",
					organizationId: signal.organizationId,
					nodeId: signal.nodeId,
					ruleId: rule.id,
					metric,
					percent: value,
					limit,
					minutes: rule.minutes,
					at: new Date(now).toISOString(),
				});
			}
			return;
		}
		state.overSince = null;
		if (state.fired && value <= limit - REARM_MARGIN) state.fired = false;
	}

	private async rulesFor(organizationId: string, now: number): Promise<ThresholdRule[]> {
		const cached = this.cache.get(organizationId);
		if (cached && now - cached.at < this.opts.ruleCacheMs) return cached.rules;
		const rows = await this.db
			.select({
				id: notificationRule.id,
				events: notificationRule.events,
				t: notificationRule.thresholds,
			})
			.from(notificationRule)
			.innerJoin(notificationChannel, eq(notificationChannel.id, notificationRule.channelId))
			.where(
				and(
					eq(notificationRule.organizationId, organizationId),
					eq(notificationRule.enabled, true),
					eq(notificationChannel.enabled, true),
				),
			);
		const rules: ThresholdRule[] = rows.flatMap((r) =>
			r.t && r.events.includes("node.resource_threshold")
				? [
						{
							id: r.id,
							minutes: r.t.minutes,
							limits: { cpu: r.t.cpuPercent, memory: r.t.memoryPercent, disk: r.t.diskPercent },
						},
					]
				: [],
		);
		this.cache.set(organizationId, { at: now, rules });
		const live = new Set(rules.map((r) => r.id));
		for (const key of this.state.keys()) {
			const ruleId = key.split(":")[0] ?? "";
			if (!live.has(ruleId)) this.state.delete(key);
		}
		return rules;
	}
}

/**
 * `service.unhealthy`: a workload that was running (or degraded) and is now reported `failed`. A workload seen
 * failing for the first time since the API started has no known good state and is not reported.
 */
export class ServiceHealthTracker {
	private readonly last = new Map<string, WorkloadPhase>();

	constructor(
		private readonly db: Database,
		private readonly publish: Publish,
		private readonly now: () => Date = () => new Date(),
	) {}

	async observe(signal: StatusSignal): Promise<void> {
		const previous = this.last.get(signal.serviceId);
		this.last.set(signal.serviceId, signal.phase);
		if (signal.phase !== "failed" || (previous !== "running" && previous !== "degraded")) return;
		const row = (
			await this.db
				.select({ organizationId: service.organizationId })
				.from(service)
				.where(eq(service.id, signal.serviceId))
				.limit(1)
		)[0];
		if (!row) return;
		this.publish({
			kind: "service.unhealthy",
			organizationId: row.organizationId,
			serviceId: signal.serviceId,
			message: signal.message,
			at: this.now().toISOString(),
		});
	}
}
