import type { DeploymentStatus } from "@wcws/shared";

export type StageKey = "queued" | "build" | "push" | "scan" | "deploy" | "healthcheck";

export type StageState =
	| "pending"
	| "running"
	| "done"
	| "failed"
	| "skipped"
	| "cancelled"
	| "rolled_back";

export interface StageDef {
	key: StageKey;
	label: string;
	/** The deployment status that means "this stage is in flight". */
	status: DeploymentStatus;
}

export const STAGES: readonly StageDef[] = [
	{ key: "queued", label: "Queued", status: "queued" },
	{ key: "build", label: "Build", status: "building" },
	{ key: "push", label: "Push", status: "pushing" },
	{ key: "scan", label: "Scan", status: "scanning" },
	{ key: "deploy", label: "Deploy", status: "deploying" },
	{ key: "healthcheck", label: "Healthcheck", status: "healthcheck" },
];

export interface TimelineInput {
	status: DeploymentStatus;
	/** Stage that was in flight when a failed / cancelled / rolled_back run stopped. */
	failedAt?: StageKey;
	skipped?: readonly StageKey[];
	durationsMs?: Partial<Record<StageKey, number>>;
	/** Rolled-back runs: stage the failure came from. Falls back to `failedAt`, then `healthcheck`. */
	rolledBackFrom?: StageKey;
}

export interface StageView {
	key: StageKey;
	label: string;
	state: StageState;
	durationMs?: number;
}

export interface Timeline {
	stages: StageView[];
	rolledBack: boolean;
	terminal: boolean;
	activeKey?: StageKey;
}

const TERMINAL: readonly DeploymentStatus[] = ["succeeded", "failed", "cancelled", "rolled_back"];

function stageIndex(key: StageKey): number {
	return STAGES.findIndex((s) => s.key === key);
}

/** Index of the stage an in-flight status is running, or -1 for terminal statuses. */
function runningIndex(status: DeploymentStatus): number {
	return STAGES.findIndex((s) => s.status === status);
}

/** Pure per-stage mapping; see `buildTimeline` for the overall flags. */
export function mapDeploymentToStages(input: TimelineInput): StageView[] {
	return buildTimeline(input).stages;
}

export function buildTimeline(input: TimelineInput): Timeline {
	const { status, durationsMs } = input;
	const skipped = new Set(input.skipped ?? []);
	const running = runningIndex(status);

	/** The stage a failed / cancelled run stopped at. */
	const stopIndex = (): number => {
		const given = input.failedAt;
		if (given) return stageIndex(given);
		const first = STAGES.findIndex((s) => !skipped.has(s.key));
		return first === -1 ? 0 : first;
	};

	const stopAt =
		status === "failed" || status === "cancelled"
			? stopIndex()
			: status === "rolled_back"
				? stageIndex(input.rolledBackFrom ?? input.failedAt ?? "healthcheck")
				: -1;

	const stateFor = (key: StageKey, i: number): StageState => {
		if (running !== -1) {
			if (i === running) return "running";
			if (i < running) return skipped.has(key) ? "skipped" : "done";
			return skipped.has(key) ? "skipped" : "pending";
		}
		if (status === "succeeded") return skipped.has(key) ? "skipped" : "done";
		if (i === stopAt) return status === "cancelled" ? "cancelled" : "failed";
		if (skipped.has(key)) return "skipped";
		return i < stopAt ? "done" : "pending";
	};

	const stages = STAGES.map((def, i): StageView => {
		const view: StageView = { key: def.key, label: def.label, state: stateFor(def.key, i) };
		const ms = durationsMs?.[def.key];
		if (ms !== undefined) view.durationMs = ms;
		return view;
	});

	const timeline: Timeline = {
		stages,
		rolledBack: status === "rolled_back",
		terminal: TERMINAL.includes(status),
	};
	const active = stages.find((s) => s.state === "running");
	if (active) timeline.activeKey = active.key;
	return timeline;
}

export const STATE_WORD: Record<StageState, string> = {
	pending: "Pending",
	running: "In progress",
	done: "Completed",
	failed: "Failed",
	skipped: "Skipped",
	cancelled: "Cancelled",
	rolled_back: "Rolled back",
};

/** 840 -> "840ms", 12_400 -> "12s", 72_000 -> "1m 12s", 3_900_000 -> "1h 5m". */
export function formatStageDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	const whole = Math.round(ms);
	if (whole < 1000) return `${whole}ms`;
	const totalSeconds = Math.round(whole / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
