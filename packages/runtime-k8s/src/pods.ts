import type { V1ContainerStatus, V1Pod } from "@kubernetes/client-node";

export type PodProblem = {
	pod: string;
	reason: string;
	message: string;
	/** Will not fix itself: rollout should fail now instead of waiting for the deadline. */
	fatal: boolean;
	/** Image pull failures are retried by the kubelet, so they only become fatal after a grace period. */
	pull: boolean;
};

const IMMEDIATE_FAILURES: Record<string, true> = {
	InvalidImageName: true,
	CreateContainerConfigError: true,
	CreateContainerError: true,
	ErrImageNeverPull: true,
	ImageInspectError: true,
	RunContainerError: true,
};
const PULL_FAILURES: Record<string, true> = { ErrImagePull: true, ImagePullBackOff: true };

export function isPodReady(pod: V1Pod): boolean {
	return (
		pod.status?.phase === "Running" &&
		(pod.status.conditions ?? []).some((c) => c.type === "Ready" && c.status === "True")
	);
}

export function podName(pod: V1Pod): string {
	return pod.metadata?.name ?? "unknown";
}

function terminationNote(s: V1ContainerStatus): string {
	const t = s.lastState?.terminated ?? s.state?.terminated;
	if (!t) return "";
	const parts = [`exited with code ${t.exitCode}`];
	if (t.reason) parts.push(t.reason);
	if (t.message) parts.push(t.message.trim());
	return ` (last run ${parts.join(", ")})`;
}

function containerProblem(pod: string, s: V1ContainerStatus): PodProblem | undefined {
	const waiting = s.state?.waiting;
	if (waiting?.reason) {
		const reason = waiting.reason;
		const detail = waiting.message ? `: ${waiting.message.trim()}` : "";
		if (Object.hasOwn(IMMEDIATE_FAILURES, reason)) {
			return {
				pod,
				reason,
				message: `container ${s.name} ${reason}${detail}`,
				fatal: true,
				pull: false,
			};
		}
		if (Object.hasOwn(PULL_FAILURES, reason)) {
			return {
				pod,
				reason,
				message: `container ${s.name} ${reason}${detail}`,
				fatal: false,
				pull: true,
			};
		}
		if (reason === "CrashLoopBackOff") {
			return {
				pod,
				reason,
				message: `container ${s.name} is crash looping${terminationNote(s)}`,
				fatal: true,
				pull: false,
			};
		}
	}
	const t = s.state?.terminated;
	if (t && t.exitCode !== 0) {
		return {
			pod,
			reason: t.reason ?? "Error",
			message: `container ${s.name} ${terminationNote(s).trim() || "failed"}`,
			fatal: false,
			pull: false,
		};
	}
	if (s.lastState?.terminated?.reason === "OOMKilled") {
		return {
			pod,
			reason: "OOMKilled",
			message: `container ${s.name} was killed for exceeding its memory limit`,
			fatal: false,
			pull: false,
		};
	}
	return undefined;
}

/** Everything wrong with a set of pods, most severe first. */
export function podProblems(pods: V1Pod[]): PodProblem[] {
	const out: PodProblem[] = [];
	for (const pod of pods) {
		const name = podName(pod);
		const unschedulable = (pod.status?.conditions ?? []).find(
			(c) => c.type === "PodScheduled" && c.status === "False",
		);
		if (unschedulable) {
			out.push({
				pod: name,
				reason: unschedulable.reason ?? "Unschedulable",
				message: `pod ${name} cannot be scheduled: ${unschedulable.message ?? "no node fits"}`,
				fatal: false,
				pull: false,
			});
		}
		for (const s of [
			...(pod.status?.initContainerStatuses ?? []),
			...(pod.status?.containerStatuses ?? []),
		]) {
			const p = containerProblem(name, s);
			if (p) out.push(p);
		}
	}
	return out.sort((a, b) => Number(b.fatal) - Number(a.fatal));
}

export function describeProblems(problems: PodProblem[], max = 3): string {
	const unique = [...new Map(problems.map((p) => [`${p.reason}|${p.message}`, p])).values()];
	const shown = unique.slice(0, max).map((p) => `${p.reason}: ${p.message}`);
	const more = unique.length > max ? ` (+${unique.length - max} more)` : "";
	return shown.join("; ") + more;
}
