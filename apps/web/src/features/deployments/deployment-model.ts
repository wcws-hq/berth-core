import type { DeploymentStatus } from "@wcws/shared";
import { DEPLOYMENT_STATUSES } from "@wcws/shared";
import { STAGES, type StageKey } from "@/ui/deploy-timeline-model";
import type { StatusTone } from "@/ui/status-dot";

export interface StatusMeta {
	label: string;
	tone: StatusTone;
	/** Still moving: the dot pulses and the row reads as live. */
	live: boolean;
}

export const STATUS_META: Record<DeploymentStatus, StatusMeta> = {
	queued: { label: "Queued", tone: "muted", live: true },
	building: { label: "Building", tone: "accent", live: true },
	pushing: { label: "Pushing", tone: "accent", live: true },
	scanning: { label: "Scanning", tone: "accent", live: true },
	deploying: { label: "Deploying", tone: "accent", live: true },
	healthcheck: { label: "Health check", tone: "accent", live: true },
	succeeded: { label: "Succeeded", tone: "success", live: false },
	failed: { label: "Failed", tone: "danger", live: false },
	cancelled: { label: "Cancelled", tone: "warn", live: false },
	rolled_back: { label: "Rolled back", tone: "warn", live: false },
};

export const isActiveStatus = (status: DeploymentStatus): boolean => STATUS_META[status].live;

/** Statuses a person filters by: "active" groups every in-flight state. */
export const FILTER_STATUSES: readonly { value: string; label: string }[] = [
	{ value: "any", label: "Any status" },
	{ value: "active", label: "In progress" },
	{ value: "succeeded", label: "Succeeded" },
	{ value: "failed", label: "Failed" },
	{ value: "rolled_back", label: "Rolled back" },
	{ value: "cancelled", label: "Cancelled" },
];

/** The `status` array for `deployment.list`, or undefined for "any". */
export function statusFilter(value: string): DeploymentStatus[] | undefined {
	if (value === "any") return undefined;
	if (value === "active") return DEPLOYMENT_STATUSES.filter(isActiveStatus);
	return DEPLOYMENT_STATUSES.filter((s) => s === value);
}

const TRIGGER_LABELS: Record<string, string> = {
	manual: "Manual deploy",
	rollback: "Rollback",
	webhook: "Git push",
	preview: "Pull request preview",
	template: "Template",
	api: "API",
	restart: "Restart",
};

export function triggerLabel(trigger: string): string {
	return TRIGGER_LABELS[trigger] ?? trigger;
}

/** Who or what started a deployment, for one table cell. */
export function actorLabel(d: { trigger: string; triggeredByName: string | null }): string {
	if (d.triggeredByName) return d.triggeredByName;
	return d.trigger === "webhook" || d.trigger === "preview" ? "Git provider" : "System";
}

export function shortCommit(sha: string | null): string | null {
	return sha ? sha.slice(0, 7) : null;
}

export interface StageProfile {
	failedAt?: StageKey;
	skipped: StageKey[];
	durationsMs: Partial<Record<StageKey, number>>;
}

interface StageLine {
	text: string;
	stream?: string;
	ts?: number | string | Date;
}

const STAGE_LINE = /^Stage: (building|pushing|scanning|deploying|healthcheck)$/;
const STATUS_TO_KEY: Record<string, StageKey> = {
	building: "build",
	pushing: "push",
	scanning: "scan",
	deploying: "deploy",
	healthcheck: "healthcheck",
};

const toMs = (ts: StageLine["ts"]): number | null => {
	if (ts === undefined) return null;
	const n = ts instanceof Date ? ts.getTime() : typeof ts === "number" ? ts : Date.parse(ts);
	return Number.isNaN(n) ? null : n;
};

/**
 * The engine writes a `Stage: <status>` system line when each stage starts. That is the only record
 * of which stages ran, so the timeline's skipped stages, stage durations and "failed at" come from it.
 * `endedAt` closes the last stage (the deployment's finish time, or now while it is running).
 */
export function stageProfile(
	lines: readonly StageLine[],
	status: DeploymentStatus,
	endedAt: number | null,
): StageProfile {
	const seen: { key: StageKey; at: number | null }[] = [];
	for (const line of lines) {
		if (line.stream !== undefined && line.stream !== "system") continue;
		const match = STAGE_LINE.exec(line.text);
		const key = match?.[1] ? STATUS_TO_KEY[match[1]] : undefined;
		if (key && !seen.some((s) => s.key === key)) seen.push({ key, at: toMs(line.ts) });
	}
	const durationsMs: Partial<Record<StageKey, number>> = {};
	seen.forEach((entry, i) => {
		const end = seen[i + 1]?.at ?? endedAt;
		if (entry.at !== null && end !== null && end >= entry.at)
			durationsMs[entry.key] = end - entry.at;
	});
	const lastIndex = Math.max(-1, ...seen.map((s) => STAGES.findIndex((d) => d.key === s.key)));
	const ran = new Set(seen.map((s) => s.key));
	const skipped = STAGES.filter(
		(s) => s.key !== "queued" && !ran.has(s.key) && STAGES.indexOf(s) < lastIndex,
	).map((s) => s.key);
	const last = seen.at(-1)?.key;
	const profile: StageProfile = { skipped, durationsMs };
	if (last && (status === "failed" || status === "cancelled" || status === "rolled_back")) {
		profile.failedAt = last;
	} else if (!last && (status === "failed" || status === "cancelled")) {
		profile.failedAt = "queued";
	}
	// A finished run that never logged a stage after the last one it entered skipped it, except the
	// health check: the node gates the rollout on health inside the deploy stage, so it ran.
	if (status === "succeeded" && last) {
		const lastIdx = STAGES.findIndex((s) => s.key === last);
		for (const s of STAGES) {
			if (
				s.key !== "queued" &&
				s.key !== "healthcheck" &&
				!ran.has(s.key) &&
				STAGES.indexOf(s) > lastIdx
			) {
				profile.skipped.push(s.key);
			}
		}
	}
	return profile;
}

export interface TailLine {
	id: number;
	ts: string;
	stream: "stdout" | "stderr" | "system";
	line: string;
}

/** Most lines kept in the browser for one deployment; older ones scroll away. */
export const MAX_TAIL_LINES = 20_000;

/**
 * Merge a batch from `deployment.tail`. Ids only grow, so anything at or below the last id is a
 * replay (the SSE connection restarts from the beginning when it reconnects) and is dropped.
 */
export function appendTail(prev: readonly TailLine[], batch: readonly TailLine[]): TailLine[] {
	const lastId = prev.at(-1)?.id ?? 0;
	const fresh = batch.filter((l) => l.id > lastId);
	if (fresh.length === 0) return prev as TailLine[];
	const merged = [...prev, ...fresh];
	return merged.length > MAX_TAIL_LINES ? merged.slice(merged.length - MAX_TAIL_LINES) : merged;
}
