/** Wording and tones for the scaling UI. Pure, so the components stay thin and this is what the tests cover. */

export type DecisionAction = "scale_up" | "scale_down" | "sleep" | "wake" | "reset" | "failed";
export type DecisionTrigger = "auto" | "manual" | "waker" | "deploy";

export const ACTION_LABEL: Record<DecisionAction, string> = {
	scale_up: "Scaled up",
	scale_down: "Scaled down",
	sleep: "Fell asleep",
	wake: "Woke up",
	reset: "Deployed",
	failed: "Could not scale",
};

export const ACTION_TONE: Record<
	DecisionAction,
	"success" | "info" | "accent" | "danger" | "neutral"
> = {
	scale_up: "success",
	scale_down: "info",
	sleep: "neutral",
	wake: "accent",
	reset: "neutral",
	failed: "danger",
};

export const TRIGGER_LABEL: Record<DecisionTrigger, string> = {
	auto: "Autoscaler",
	manual: "A person",
	waker: "A request",
	deploy: "A deployment",
};

export type ScalingView = {
	scalable: boolean;
	state: "awake" | "asleep" | "off";
	mode: "fixed" | "auto";
	readyReplicas: number | null;
	desiredReplicas: number | null;
	maxReplicas: number | null;
	pendingDeploy: boolean;
	nodeCanSleep: boolean;
};

/** "2 of 3 ready", "asleep", or "3 running" for the Overview. */
export function replicasLine(view: ScalingView): string {
	if (view.state === "asleep") return "Asleep: no replicas run until the next request";
	const ready = view.readyReplicas;
	const desired = view.desiredReplicas;
	if (ready === null || desired === null) return "Waiting for the node to report";
	return ready === desired ? `${ready} running` : `${ready} of ${desired} ready`;
}

/** What a decision changed, e.g. "1 to 3 replicas" or "to sleep". */
export function changeLine(d: {
	action: DecisionAction;
	fromReplicas: number;
	toReplicas: number;
}): string {
	if (d.action === "sleep") return `${d.fromReplicas} to sleep`;
	if (d.action === "wake") return `to ${d.toReplicas} replica${d.toReplicas === 1 ? "" : "s"}`;
	if (d.action === "reset") return `${d.toReplicas} replica${d.toReplicas === 1 ? "" : "s"}`;
	return `${d.fromReplicas} to ${d.toReplicas} replicas`;
}

/** Whether the Wake now button shows: the loop says asleep and the person may deploy. */
export function canWake(view: ScalingView, mayDeploy: boolean): boolean {
	return view.state === "asleep" && mayDeploy;
}
