import { wakeReplicas } from "./scaling";
import type { ServiceSpec } from "./spec";

/** Share of a server's memory that, once promised to services, leaves little room for the system, the proxy and builds. */
export const COMMIT_TIGHT_PERCENT = 75;
/** Share of its own memory limit at which a service is called close to being killed. */
export const NEAR_LIMIT_PERCENT = 90;

export type CommitmentLevel = "ok" | "tight" | "over";

export type MemoryCommitment = {
	committedMiB: number;
	/** Promised memory as a share of the server's memory; null when the server's memory is not known. */
	percent: number | null;
	/** Null when the server's memory is not known. */
	level: CommitmentLevel | null;
};

/**
 * The memory a service asks for: its limit times the replicas it runs. A sleeping or autoscaled service counts the
 * replicas it wakes to, because it can wake at any moment. A stopped service asks for nothing.
 */
export function serviceMemoryMiB(
	spec: Pick<ServiceSpec, "resources" | "replicas" | "scaling">,
	desiredState: string,
): number {
	if (desiredState !== "running") return 0;
	return spec.resources.memoryMiB * wakeReplicas(spec.scaling, spec.replicas);
}

/** Compare what services are promised with what the server has. Limits are ceilings, not reservations, so over means a busy moment can make the kernel kill something. */
export function memoryCommitment(
	totalMiB: number | null,
	askedMiB: ReadonlyArray<number>,
): MemoryCommitment {
	const committedMiB = askedMiB.reduce((sum, n) => sum + n, 0);
	if (totalMiB === null || totalMiB <= 0) return { committedMiB, percent: null, level: null };
	const percent = (committedMiB / totalMiB) * 100;
	const level: CommitmentLevel =
		percent > 100 ? "over" : percent >= COMMIT_TIGHT_PERCENT ? "tight" : "ok";
	return { committedMiB, percent, level };
}

/** How full a service's memory is against its limit, or null when either number is missing. */
export function memoryUsePercent(usedMiB: number | null, limitMiB: number): number | null {
	if (usedMiB === null || limitMiB <= 0) return null;
	return (usedMiB / limitMiB) * 100;
}
