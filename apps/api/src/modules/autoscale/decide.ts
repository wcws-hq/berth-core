import type { AutoscaleSignals } from "@wcws/db";
import { awakeFloor, type Scaling, type Sleep } from "@wcws/shared";

/**
 * The autoscaler's arithmetic, with no clock, database or node in it: the loop reads the numbers, this decides.
 *
 * - A signal is the average over the stabilization window, as a share of what one replica may use. The wanted count
 *   is the Kubernetes rule `ceil(current * value / target)`, per signal; the highest signal wins.
 * - Hysteresis: nothing moves while every signal is within 10% of its target. A scale down also needs every look
 *   (heartbeat sample) in the window to agree and every targeted signal to be present, so a gap in the data never
 *   removes capacity.
 * - Steps are bounded: up at most doubles the count, down removes a quarter (at least one replica) at a time.
 * - Cooldowns: up waits `scaleUpCooldownSec` after the last scale up; down waits `scaleDownCooldownSec` after the
 *   last scale in either direction.
 * - Only replicas that are ready count. While some are starting or unhealthy nothing moves, because the signals
 *   describe a fleet that is not the one that was asked for.
 * - The bounds always hold: below the floor goes up and above the ceiling goes down at once, whatever the signals say.
 */

/** A signal within this share of its target does not move the count. */
const TOLERANCE = 0.1;
/** Looks that must agree before a scale down, when the window is long enough to hold them. */
const MIN_LOOKS_FOR_SCALE_DOWN = 3;

export type Sample = { cpuPercent: number; memoryMiB: number };

export type DecideInput = {
	scaling: Scaling;
	/** The ceiling: the spec's maximum or else the organization's limit. */
	maxReplicas: number;
	resources: { cpuMillis: number; memoryMiB: number };
	/** Replicas the control plane last set. */
	current: number;
	/** Replicas the node reports ready. */
	ready: number;
	/** Workload CPU and memory (summed over replicas) at each heartbeat of the window, oldest first. */
	samples: readonly Sample[];
	/** Requests per second over the window; null when there is no request data at all. */
	requestsPerSec: number | null;
	nowMs: number;
	lastScaleUpMs: number | null;
	lastScaleDownMs: number | null;
};

export type Decision = {
	action: "hold" | "up" | "down";
	/** The count to scale to. Equals `current` on hold. */
	to: number;
	reason: string;
	signals: AutoscaleSignals;
};

const round = (n: number, digits = 1): number => {
	const f = 10 ** digits;
	return Math.round(n * f) / f;
};

const avg = (values: readonly number[]): number | null =>
	values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;

/** CPU use of one replica as a share of its limit: heartbeat CPU is percent of one core, summed over replicas. */
function cpuShare(sample: Sample, ready: number, cpuMillis: number): number {
	return (sample.cpuPercent / ready / (cpuMillis / 10)) * 100;
}

function memoryShare(sample: Sample, ready: number, memoryMiB: number): number {
	return (sample.memoryMiB / ready / memoryMiB) * 100;
}

const wantedFor = (current: number, value: number | null, target: number | undefined) =>
	value === null || target === undefined || target <= 0
		? null
		: Math.ceil((current * value) / target);

function secondsLeft(untilMs: number, nowMs: number): number {
	return Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
}

export function decideReplicas(input: DecideInput): Decision {
	const { scaling, current, ready, nowMs } = input;
	const floor = awakeFloor(scaling);
	const max = Math.max(floor, input.maxReplicas);
	const target = scaling.target;

	const cpuValues = input.samples.map((s) =>
		cpuShare(s, Math.max(1, ready), input.resources.cpuMillis),
	);
	const memValues = input.samples.map((s) =>
		memoryShare(s, Math.max(1, ready), input.resources.memoryMiB),
	);
	const cpu = target.cpuPercent === undefined ? null : avg(cpuValues);
	const memory = target.memoryPercent === undefined ? null : avg(memValues);
	const perReplicaRps =
		target.requestsPerReplicaPerSec === undefined || input.requestsPerSec === null
			? null
			: input.requestsPerSec / Math.max(1, ready);
	const wanted = {
		cpu: wantedFor(current, cpu, target.cpuPercent),
		memory: wantedFor(current, memory, target.memoryPercent),
		requests: wantedFor(current, perReplicaRps, target.requestsPerReplicaPerSec),
	};
	const signals: AutoscaleSignals = {
		cpuPercent: cpu === null ? null : round(cpu),
		memoryPercent: memory === null ? null : round(memory),
		requestsPerReplicaPerSec: perReplicaRps === null ? null : round(perReplicaRps, 2),
		readyReplicas: ready,
		wanted,
		idleMinutes: null,
	};
	const hold = (reason: string): Decision => ({ action: "hold", to: current, reason, signals });

	if (scaling.mode !== "auto") return hold("Autoscaling is off for this service.");
	if (current < floor) {
		return {
			action: "up",
			to: Math.min(floor, max),
			reason: `The service runs ${current} replica(s), below its minimum of ${floor}.`,
			signals,
		};
	}
	if (current > max) {
		return {
			action: "down",
			to: max,
			reason: `The service runs ${current} replicas, above its maximum of ${max}.`,
			signals,
		};
	}
	if (ready < current) {
		return hold(`Waiting for ${current - ready} of ${current} replica(s) to become ready.`);
	}

	const ratios: number[] = [];
	const names: string[] = [];
	const push = (value: number | null, goal: number | undefined, label: string): void => {
		if (value === null || goal === undefined) return;
		ratios.push(value / goal);
		names.push(label);
	};
	push(cpu, target.cpuPercent, "CPU");
	push(memory, target.memoryPercent, "memory");
	push(perReplicaRps, target.requestsPerReplicaPerSec, "requests");
	if (ratios.length === 0) return hold("No metrics yet for the configured targets.");

	const describe = (): string => {
		const parts: string[] = [];
		if (cpu !== null && target.cpuPercent !== undefined) {
			parts.push(`CPU ${round(cpu)}% of the limit (target ${target.cpuPercent}%)`);
		}
		if (memory !== null && target.memoryPercent !== undefined) {
			parts.push(`memory ${round(memory)}% of the limit (target ${target.memoryPercent}%)`);
		}
		if (perReplicaRps !== null && target.requestsPerReplicaPerSec !== undefined) {
			parts.push(
				`${round(perReplicaRps, 2)} requests/s per replica (target ${target.requestsPerReplicaPerSec})`,
			);
		}
		return parts.join(", ");
	};

	const present = Object.values(wanted).filter((w): w is number => w !== null);
	const up = Math.max(...present);
	if (Math.max(...ratios) > 1 + TOLERANCE && up > current) {
		const to = Math.min(max, up, Math.max(current + 1, current * 2));
		if (to <= current) return hold(`At the maximum of ${max} replicas. ${describe()}.`);
		const last = input.lastScaleUpMs;
		const ready_at = last === null ? 0 : last + scaling.scaleUpCooldownSec * 1000;
		if (nowMs < ready_at) {
			return hold(
				`Wants ${to} replicas (${describe()}), waiting ${secondsLeft(ready_at, nowMs)}s for the scale up cooldown.`,
			);
		}
		return {
			action: "up",
			to,
			reason: `${describe()}: scaling up from ${current} to ${to}.`,
			signals,
		};
	}

	const targeted = [
		target.cpuPercent,
		target.memoryPercent,
		target.requestsPerReplicaPerSec,
	].filter((t) => t !== undefined).length;
	const missing = targeted > ratios.length;
	if (missing || Math.max(...ratios) >= 1 - TOLERANCE || current <= floor) {
		return hold(`Within the target range. ${describe()}.`);
	}
	// The highest signal decides how low the count may go.
	const needed = up;
	const stepDown = Math.max(1, Math.floor(current * 0.25));
	const to = Math.max(floor, needed, current - stepDown);
	if (to >= current) return hold(`Within the target range. ${describe()}.`);

	// Every look in the window must agree, or one quiet sample would take capacity away.
	const looksNeeded = scaling.stabilizationSec >= 30 ? MIN_LOOKS_FOR_SCALE_DOWN : 1;
	const agreeing = input.samples.filter((_, i) => {
		const cpuWant = target.cpuPercent === undefined ? 0 : (cpuValues[i] ?? 0) / target.cpuPercent;
		const memWant =
			target.memoryPercent === undefined ? 0 : (memValues[i] ?? 0) / target.memoryPercent;
		return Math.max(cpuWant, memWant) < 1 - TOLERANCE;
	}).length;
	const needsLooks = target.cpuPercent !== undefined || target.memoryPercent !== undefined;
	if (needsLooks && (input.samples.length < looksNeeded || agreeing < input.samples.length)) {
		return hold(`Looks idle, but the window does not agree yet. ${describe()}.`);
	}
	const lastChange = Math.max(input.lastScaleUpMs ?? 0, input.lastScaleDownMs ?? 0);
	const downAt = lastChange === 0 ? 0 : lastChange + scaling.scaleDownCooldownSec * 1000;
	if (nowMs < downAt) {
		return hold(
			`Could drop to ${to} replicas (${describe()}), waiting ${secondsLeft(downAt, nowMs)}s for the scale down cooldown.`,
		);
	}
	return {
		action: "down",
		to,
		reason: `${describe()}: scaling down from ${current} to ${to}.`,
		signals,
	};
}

export type SleepInput = {
	sleep: Sleep;
	nowMs: number;
	/** When the service last became active: its last deploy finishing, or the last time it woke or scaled up. */
	awakeSinceMs: number;
	/** The newest request that counts, or null when there has been none. */
	lastRequestMs: number | null;
};

export type SleepDecision = { sleep: boolean; idleMinutes: number; reason: string };

/** Whether an awake service has been idle long enough to sleep. Time since the later of activity and last request. */
export function decideSleep(input: SleepInput): SleepDecision {
	const since = Math.max(input.awakeSinceMs, input.lastRequestMs ?? 0);
	const idleMinutes = Math.max(0, (input.nowMs - since) / 60_000);
	const limit = input.sleep.idleMinutes;
	if (idleMinutes >= limit) {
		return {
			sleep: true,
			idleMinutes,
			reason: `No requests for ${Math.floor(idleMinutes)} minutes (the limit is ${limit}).`,
		};
	}
	return {
		sleep: false,
		idleMinutes,
		reason: `Idle for ${Math.floor(idleMinutes)} of ${limit} minutes.`,
	};
}

export type DeployReplicasInput = {
	/** `replicas` of the spec being deployed. */
	specReplicas: number;
	scaling: Scaling | undefined;
	maxReplicas: number;
	state: { state: "awake" | "asleep"; currentReplicas: number; specReplicas: number } | null;
};

/**
 * The replica count a deployment starts with. Fixed services use `replicas`. An autoscaled service keeps the count
 * the autoscaler had reached, so a deploy does not drop its capacity, unless the spec's `replicas` was edited since
 * (a manual change of the initial count) or the service was asleep. Always inside the bounds.
 */
export function replicasForDeploy(input: DeployReplicasInput): number {
	const { scaling, specReplicas, state } = input;
	if (scaling === undefined || scaling.mode !== "auto") return specReplicas;
	const floor = awakeFloor(scaling);
	const max = Math.max(floor, input.maxReplicas);
	const keep = state !== null && state.state === "awake" && state.specReplicas === specReplicas;
	const base = keep ? state.currentReplicas : specReplicas;
	return Math.min(max, Math.max(floor, base));
}
