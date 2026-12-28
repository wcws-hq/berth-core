import type { ServiceSpec } from "@wcws/shared";

/** The Scaling section as text fields, the way the other sections keep numbers until they are validated. */
export type ScalingForm = {
	/** Off leaves `scaling` out of the spec: a fixed replica count, as before. */
	enabled: boolean;
	mode: "fixed" | "auto";
	minReplicas: string;
	/** Empty means the organization's replica limit. */
	maxReplicas: string;
	cpuPercent: string;
	memoryPercent: string;
	requestsPerReplicaPerSec: string;
	scaleUpCooldownSec: string;
	scaleDownCooldownSec: string;
	stabilizationSec: string;
	sleepEnabled: boolean;
	idleMinutes: string;
	wakeTimeoutSec: string;
	confirmVolumes: boolean;
};

export const defaultScalingForm: ScalingForm = {
	enabled: false,
	mode: "fixed",
	minReplicas: "1",
	maxReplicas: "",
	cpuPercent: "70",
	memoryPercent: "",
	requestsPerReplicaPerSec: "",
	scaleUpCooldownSec: "60",
	scaleDownCooldownSec: "300",
	stabilizationSec: "120",
	sleepEnabled: false,
	idleMinutes: "30",
	wakeTimeoutSec: "30",
	confirmVolumes: false,
};

type Scaling = NonNullable<ServiceSpec["scaling"]>;

const text = (n: number | undefined): string => (n === undefined ? "" : String(n));
const num = (s: string): number | undefined => (s.trim() === "" ? undefined : Number(s));

export function scalingToForm(scaling: Scaling | undefined): ScalingForm {
	if (!scaling) return defaultScalingForm;
	return {
		enabled: true,
		mode: scaling.mode,
		minReplicas: String(scaling.minReplicas),
		maxReplicas: text(scaling.maxReplicas),
		cpuPercent: text(scaling.target.cpuPercent),
		memoryPercent: text(scaling.target.memoryPercent),
		requestsPerReplicaPerSec: text(scaling.target.requestsPerReplicaPerSec),
		scaleUpCooldownSec: String(scaling.scaleUpCooldownSec),
		scaleDownCooldownSec: String(scaling.scaleDownCooldownSec),
		stabilizationSec: String(scaling.stabilizationSec),
		sleepEnabled: scaling.sleep.enabled,
		idleMinutes: String(scaling.sleep.idleMinutes),
		wakeTimeoutSec: String(scaling.sleep.wakeTimeoutSec),
		confirmVolumes: scaling.sleep.confirmVolumes,
	};
}

/** The spec fragment for the form; undefined when scaling is off, so the key is left out and the spec is unchanged. */
export function scalingFromForm(f: ScalingForm): Record<string, unknown> | undefined {
	if (!f.enabled) return undefined;
	const auto = f.mode === "auto";
	const target = {
		...(auto && num(f.cpuPercent) !== undefined ? { cpuPercent: num(f.cpuPercent) } : {}),
		...(auto && num(f.memoryPercent) !== undefined ? { memoryPercent: num(f.memoryPercent) } : {}),
		...(auto && num(f.requestsPerReplicaPerSec) !== undefined
			? { requestsPerReplicaPerSec: num(f.requestsPerReplicaPerSec) }
			: {}),
	};
	return {
		mode: f.mode,
		minReplicas: num(f.minReplicas),
		...(auto && num(f.maxReplicas) !== undefined ? { maxReplicas: num(f.maxReplicas) } : {}),
		target,
		scaleUpCooldownSec: num(f.scaleUpCooldownSec),
		scaleDownCooldownSec: num(f.scaleDownCooldownSec),
		stabilizationSec: num(f.stabilizationSec),
		sleep: {
			enabled: f.sleepEnabled,
			idleMinutes: num(f.idleMinutes),
			wakeTimeoutSec: num(f.wakeTimeoutSec),
			confirmVolumes: f.confirmVolumes,
		},
	};
}

/** A plain sentence for what the settings mean, shown under the controls. */
export function scalingSummary(f: ScalingForm): string {
	if (!f.enabled) return "The service always runs the replica count set above.";
	const parts: string[] = [];
	if (f.mode === "auto") {
		const goals = [
			f.cpuPercent.trim() !== "" ? `CPU near ${f.cpuPercent}%` : "",
			f.memoryPercent.trim() !== "" ? `memory near ${f.memoryPercent}%` : "",
			f.requestsPerReplicaPerSec.trim() !== ""
				? `${f.requestsPerReplicaPerSec} requests per second per replica`
				: "",
		].filter((g) => g !== "");
		parts.push(
			`Runs between ${f.minReplicas || "1"} and ${f.maxReplicas || "your organization's limit"} replicas, keeping ${goals.join(" and ") || "a target you still need to set"}.`,
		);
	} else {
		parts.push("Keeps the replica count set above.");
	}
	if (f.sleepEnabled) {
		parts.push(
			`Sleeps after ${f.idleMinutes || "30"} minutes without requests and wakes on the next one, which waits up to ${f.wakeTimeoutSec || "30"} seconds.`,
		);
	}
	return parts.join(" ");
}

/** The cost hint: what sleeping saves and what it costs the first visitor. */
export const SLEEP_COST_HINT =
	"A sleeping service uses no CPU or memory, so you can host many small services on one server. The first visitor after a quiet spell waits a few seconds while it starts.";

/** Why a node cannot offer sleep, or null when it can (or the node is not known). */
export function sleepBlocker(node: { runtime: string } | undefined): string | null {
	if (node?.runtime === "kubernetes") {
		return "Kubernetes clusters can autoscale but cannot put a service to sleep, because nothing would answer requests and wake it.";
	}
	return null;
}
