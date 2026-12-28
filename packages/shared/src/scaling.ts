import { z } from "zod";

/**
 * Autoscaling and scale-to-zero. `spec.scaling` is optional and absent means a fixed replica count, exactly as before.
 * Everything here is pure: the API's autoscale module feeds it numbers and the nodes only ever see the resulting
 * replica count (`workload.scale`) and, for sleeping services, the wake settings that travel inside the workload.
 */

/** Same ceiling as `spec.replicas`. */
export const SCALING_MAX_REPLICAS = 50;
export const SCALING_DEFAULT_SCALE_UP_COOLDOWN_SEC = 60;
export const SCALING_DEFAULT_SCALE_DOWN_COOLDOWN_SEC = 300;
export const SCALING_DEFAULT_STABILIZATION_SEC = 120;
export const SLEEP_MIN_IDLE_MINUTES = 5;
export const SLEEP_MAX_IDLE_MINUTES = 10_080;
export const SLEEP_DEFAULT_IDLE_MINUTES = 30;
export const SLEEP_MIN_WAKE_TIMEOUT_SEC = 5;
export const SLEEP_MAX_WAKE_TIMEOUT_SEC = 120;
export const SLEEP_DEFAULT_WAKE_TIMEOUT_SEC = 30;

export const SCALING_MODES = ["fixed", "auto"] as const;
export const ScalingModeSchema = z.enum(SCALING_MODES);
export type ScalingMode = z.infer<typeof ScalingModeSchema>;

/** What the autoscaler keeps each replica near. A signal that is absent is not looked at. */
export const ScalingTargetSchema = z.object({
	/** Average CPU use of a replica, in percent of its CPU limit. */
	cpuPercent: z.number().int().min(10).max(95).optional(),
	/** Average memory use of a replica, in percent of its memory limit. */
	memoryPercent: z.number().int().min(10).max(95).optional(),
	/** Requests per second one replica should serve. */
	requestsPerReplicaPerSec: z.number().min(0.1).max(100_000).optional(),
});
export type ScalingTarget = z.infer<typeof ScalingTargetSchema>;

export const SleepSchema = z.object({
	enabled: z.boolean().default(false),
	/** Minutes without a real request before the service is put to sleep. */
	idleMinutes: z
		.number()
		.int()
		.min(SLEEP_MIN_IDLE_MINUTES)
		.max(SLEEP_MAX_IDLE_MINUTES)
		.default(SLEEP_DEFAULT_IDLE_MINUTES),
	/** How long the first request waits for the service to wake before it gets the "waking up" page. */
	wakeTimeoutSec: z
		.number()
		.int()
		.min(SLEEP_MIN_WAKE_TIMEOUT_SEC)
		.max(SLEEP_MAX_WAKE_TIMEOUT_SEC)
		.default(SLEEP_DEFAULT_WAKE_TIMEOUT_SEC),
	/** Acknowledges that the service has volumes: replicas that stop and start must not corrupt single-writer data. */
	confirmVolumes: z.boolean().default(false),
});
export type Sleep = z.infer<typeof SleepSchema>;

const DEFAULT_SLEEP: Sleep = {
	enabled: false,
	idleMinutes: SLEEP_DEFAULT_IDLE_MINUTES,
	wakeTimeoutSec: SLEEP_DEFAULT_WAKE_TIMEOUT_SEC,
	confirmVolumes: false,
};

export const ScalingSchema = z
	.object({
		/** `fixed` keeps `spec.replicas`; `auto` lets the control plane move the count between the bounds. */
		mode: ScalingModeSchema.default("fixed"),
		/** Lowest count the autoscaler holds. 0 is only possible with `sleep.enabled`. */
		minReplicas: z.number().int().min(0).max(SCALING_MAX_REPLICAS).default(1),
		/** Highest count. Absent means the organization's replica limit (or 50 when it has none). */
		maxReplicas: z.number().int().min(1).max(SCALING_MAX_REPLICAS).optional(),
		target: ScalingTargetSchema.default({}),
		scaleUpCooldownSec: z
			.number()
			.int()
			.min(0)
			.max(3600)
			.default(SCALING_DEFAULT_SCALE_UP_COOLDOWN_SEC),
		scaleDownCooldownSec: z
			.number()
			.int()
			.min(0)
			.max(86_400)
			.default(SCALING_DEFAULT_SCALE_DOWN_COOLDOWN_SEC),
		/** Signals are averaged over this long, and a scale down needs every look in the window to agree. */
		stabilizationSec: z.number().int().min(0).max(3600).default(SCALING_DEFAULT_STABILIZATION_SEC),
		sleep: SleepSchema.default(DEFAULT_SLEEP),
	})
	.superRefine((scaling, ctx) => {
		if (scaling.maxReplicas !== undefined && scaling.minReplicas > scaling.maxReplicas) {
			ctx.addIssue({
				code: "custom",
				path: ["minReplicas"],
				message: "The minimum cannot be higher than the maximum.",
			});
		}
		if (scaling.mode === "auto") {
			const t = scaling.target;
			if (
				t.cpuPercent === undefined &&
				t.memoryPercent === undefined &&
				t.requestsPerReplicaPerSec === undefined
			) {
				ctx.addIssue({
					code: "custom",
					path: ["target"],
					message: "Autoscaling needs at least one target: CPU, memory or requests per replica.",
				});
			}
		}
	});
export type Scaling = z.infer<typeof ScalingSchema>;
export type ScalingInput = z.input<typeof ScalingSchema>;

/** Whether a control loop has anything to do for this spec: it autoscales or it can sleep. */
export function isScalable(scaling: Scaling | undefined): scaling is Scaling {
	return scaling !== undefined && (scaling.mode === "auto" || scaling.sleep.enabled);
}

export function canSleep(scaling: Scaling | undefined): boolean {
	return scaling?.sleep.enabled === true;
}

/** The count a sleeping service wakes to: its floor, and never fewer than one. */
export function wakeReplicas(scaling: Scaling | undefined, replicas: number): number {
	if (scaling?.mode === "auto") return Math.max(1, scaling.minReplicas);
	return Math.max(1, replicas);
}

/** The ceiling the autoscaler works against: the spec's own maximum, else the organization limit, else the platform's. */
export function effectiveMaxReplicas(scaling: Scaling | undefined, policyMax?: number): number {
	return scaling?.maxReplicas ?? policyMax ?? SCALING_MAX_REPLICAS;
}

/** The lowest count while awake. Zero only exists as the sleeping state, never as an awake count. */
export function awakeFloor(scaling: Scaling): number {
	return Math.max(1, scaling.minReplicas);
}
