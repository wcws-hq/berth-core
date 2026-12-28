import { containerName, LABELS, type SleepTarget, scopeName } from "@wcws/runtime";
import { AppError, type WorkloadRef } from "@wcws/shared";
import type Docker from "dockerode";
import { DOCKER_LABELS } from "./constants";
import { type ScalingLabel, ScalingLabelSchema, type WorkloadRouting } from "./container-spec";
import { activateReplicas, nameOf, replicaIndexOf } from "./deploy";
import { type Engine, errorMessage, sleep, throwIfAborted } from "./engine";
import { waitHealthy } from "./health";
import type { IngressStore } from "./ingress-store";
import { parseRoutingLabel } from "./labels";
import type { RoutingTargets } from "./traefik";

/** What `workload.scale` needs from the runtime: the engine, the marker store and the routing writers. */
export type ScaleContext = {
	engine: Engine;
	store: IngressStore;
	drainMs: number;
	stableMs: number;
	/** The URL the proxy dials to reach the waker; undefined while the waker is not running. */
	wakerUrl(): string | undefined;
	writeRouting(ref: WorkloadRef, routing: WorkloadRouting, targets: RoutingTargets): Promise<void>;
	attachProxy(network: string): Promise<void>;
};

export type ScaleHooks = { onProgress(message: string): void; signal: AbortSignal };

export type ReplicaView = { id: string; index: number; running: boolean };

export type ScalePlan = {
	/** Existing replicas below the target that are stopped. */
	start: ReplicaView[];
	/** Indices below the target that have no container yet. */
	create: number[];
	/** Replicas at or above the target, running or not: they leave the routing, then the engine. */
	retire: ReplicaView[];
	/** Replicas below the target that already run and keep serving. */
	keep: ReplicaView[];
};

/** Which replicas of a workload start, are created, keep running or retire to reach `replicas`. Pure. */
export function planScale(existing: readonly ReplicaView[], replicas: number): ScalePlan {
	const byIndex = new Map(existing.map((r) => [r.index, r]));
	const start: ReplicaView[] = [];
	const keep: ReplicaView[] = [];
	const create: number[] = [];
	for (let index = 0; index < replicas; index++) {
		const replica = byIndex.get(index);
		if (!replica) create.push(index);
		else if (replica.running) keep.push(replica);
		else start.push(replica);
	}
	const retire = existing.filter((r) => r.index >= replicas).sort((a, b) => b.index - a.index);
	return { start, create, retire, keep };
}

/** The revision that serves: most running containers, newest on ties. Leftovers of other revisions are not scaled. */
export function servingGroup(containers: readonly Docker.ContainerInfo[]): Docker.ContainerInfo[] {
	const groups = new Map<string, Docker.ContainerInfo[]>();
	for (const c of containers) {
		const revision = c.Labels[LABELS.revision] ?? "";
		groups.set(revision, [...(groups.get(revision) ?? []), c]);
	}
	const running = (g: Docker.ContainerInfo[]) => g.filter((c) => c.State === "running").length;
	const newest = (g: Docker.ContainerInfo[]) => Math.max(...g.map((c) => c.Created));
	return (
		[...groups.values()].sort((a, b) => running(b) - running(a) || newest(b) - newest(a))[0] ?? []
	);
}

function parseScalingLabel(raw: string | undefined): ScalingLabel | undefined {
	if (raw === undefined || raw === "") return undefined;
	try {
		const parsed = ScalingLabelSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

const isLocalhost = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

/** The workloads of a node that can sleep, from their labels. A workload without both labels is not one. */
export function sleepTargetsOf(containers: readonly Docker.ContainerInfo[]): SleepTarget[] {
	const byWorkload = new Map<string, Docker.ContainerInfo[]>();
	for (const c of containers) {
		const id = c.Labels[LABELS.workloadId];
		if (id) byWorkload.set(id, [...(byWorkload.get(id) ?? []), c]);
	}
	const out: SleepTarget[] = [];
	for (const group of byWorkload.values()) {
		const serving = servingGroup(group);
		const first = serving[0];
		if (!first) continue;
		const scaling = parseScalingLabel(
			serving.map((c) => c.Labels[DOCKER_LABELS.scaling]).find((l) => l !== undefined && l !== ""),
		);
		const routing = parseRoutingLabel(
			serving.map((c) => c.Labels[DOCKER_LABELS.routing]).find((l) => l !== undefined && l !== ""),
		);
		const { [LABELS.org]: orgSlug, [LABELS.project]: projectSlug } = first.Labels;
		const { [LABELS.environment]: environmentSlug, [LABELS.name]: name } = first.Labels;
		const workloadId = first.Labels[LABELS.workloadId];
		if (!scaling?.sleep || !routing || !orgSlug || !projectSlug || !environmentSlug) continue;
		if (!name || !workloadId) continue;
		out.push({
			ref: { workloadId, orgSlug, projectSlug, environmentSlug, name },
			hosts: routing.domains.map((d) => ({
				host: d.host,
				path: d.path,
				https: d.https && !isLocalhost(d.host),
				wildcard: d.wildcard === true,
			})),
			wakeTimeoutSec: scaling.sleep.wakeTimeoutSec,
		});
	}
	return out;
}

/** The routing the containers of a workload carry (every replica has the same), or undefined when it is not routed. */
export function workloadRoutingOf(
	containers: readonly Docker.ContainerInfo[],
): WorkloadRouting | undefined {
	return parseRoutingLabel(
		containers.map((c) => c.Labels[DOCKER_LABELS.routing]).find((l) => l !== undefined && l !== ""),
	);
}

/**
 * Create payload for one more replica of a running revision, copied from an existing replica: image, environment,
 * user, limits, mounts and labels are exactly the original's. Only the name, the replica label and the identity that
 * belongs to one container (hostname) differ.
 */
function cloneOptions(
	info: Docker.ContainerInspectInfo,
	ref: WorkloadRef,
	revisionId: string,
	index: number,
): Docker.ContainerCreateOptions {
	const c = info.Config;
	return {
		name: containerName(ref, revisionId, index),
		Image: c.Image,
		User: c.User,
		Env: c.Env,
		Entrypoint: c.Entrypoint ?? undefined,
		Cmd: c.Cmd ?? undefined,
		WorkingDir: c.WorkingDir || undefined,
		ExposedPorts: c.ExposedPorts ?? undefined,
		Healthcheck: c.Healthcheck ?? undefined,
		Labels: { ...c.Labels, [LABELS.replica]: String(index) },
		HostConfig: info.HostConfig,
	};
}

type Replica = { id: string; name: string };

/**
 * Run exactly `replicas` replicas of the serving revision. Scaling up starts stopped replicas first and clones the
 * rest from a running one; scaling down takes replicas out of the routing, lets the proxy drop them, then removes
 * them. Zero stops every replica and points the routers at the waker. Routing is only ever changed to targets that
 * are healthy, and a failed start removes what it created and leaves the previous routing untouched.
 */
export async function scaleWorkload(
	ctx: ScaleContext,
	ref: WorkloadRef,
	replicas: number,
	hooks: ScaleHooks,
): Promise<void> {
	const { engine, store } = ctx;
	if ((await store.readCanary(ref)) !== null) {
		throw new AppError(
			"CONFLICT",
			`Workload ${ref.name} holds a canary: it cannot be scaled until the rollout is decided.`,
		);
	}
	const group = servingGroup(await engine.listWorkloadContainers(ref));
	const template = group[0];
	if (!template)
		throw new AppError("NOT_FOUND", `Workload ${ref.name} has no containers to scale.`);
	const scaling = parseScalingLabel(
		group.map((c) => c.Labels[DOCKER_LABELS.scaling]).find((l) => l !== undefined),
	);
	if (!scaling) {
		throw new AppError(
			"BAD_REQUEST",
			`Workload ${ref.name} was not deployed with autoscaling or sleep, so its replica count is not changed this way. Deploy it with scaling enabled first.`,
		);
	}
	const routing = workloadRoutingOf(group);
	if (replicas === 0) return sleepWorkload(ctx, ref, group, scaling, routing, hooks);

	const revisionId = template.Labels[LABELS.revision] ?? "";
	const plan = planScale(
		group.map((c) => ({ id: c.Id, index: replicaIndexOf(c), running: c.State === "running" })),
		replicas,
	);
	const nameById = new Map(group.map((c) => [c.Id, nameOf(c)]));
	const scope = scopeName(ref);
	if (routing) await ctx.attachProxy(scope);

	const started: Replica[] = [];
	const created: Replica[] = [];
	try {
		for (const r of plan.start) {
			throwIfAborted(hooks.signal);
			await engine.startContainer(r.id);
			started.push({ id: r.id, name: nameById.get(r.id) ?? r.id });
		}
		if (plan.create.length > 0) {
			const source = group.find((c) => c.State === "running") ?? template;
			const info = await engine.docker.getContainer(source.Id).inspect();
			for (const index of plan.create) {
				throwIfAborted(hooks.signal);
				const options = cloneOptions(info, ref, revisionId, index);
				const container = await engine.docker.createContainer(options);
				const replica = { id: container.id, name: options.name ?? container.id };
				created.push(replica);
				try {
					await container.start();
				} catch (err) {
					throw new AppError(
						"RUNTIME_ERROR",
						`Container ${replica.name} failed to start: ${errorMessage(err)}`,
					);
				}
			}
		}
		const fresh = [...started, ...created];
		if (fresh.length > 0)
			hooks.onProgress(`Waiting for ${fresh.length} new replica(s) to become healthy.`);
		await Promise.all(
			fresh.map((r) =>
				waitHealthy(
					engine,
					{ id: r.id, name: r.name, network: scope },
					scaling.health,
					hooks.signal,
					ctx.stableMs,
				),
			),
		);
		await activateReplicas(engine, scope, ref.name, [
			...plan.keep.map((r) => r.id),
			...fresh.map((r) => r.id),
		]);
	} catch (err) {
		await Promise.all([
			...created.map((r) => engine.removeContainer(r.id)),
			...started.map((r) => engine.stopContainer(r.id)),
		]);
		throw err;
	}

	const serving = [
		...plan.keep.map((r) => nameById.get(r.id) ?? r.id),
		...started.map((r) => r.name),
		...created.map((r) => r.name),
	];
	if (routing) await ctx.writeRouting(ref, routing, { kind: "single", servers: serving });
	if (plan.retire.length > 0) {
		hooks.onProgress(`Removing ${plan.retire.length} replica(s).`);
		if (routing && plan.retire.some((r) => r.running)) await sleep(ctx.drainMs, hooks.signal);
		await Promise.all(
			plan.retire.map(async (r) => {
				await engine.stopContainer(r.id);
				await engine.removeContainer(r.id);
			}),
		);
	}
	await store.writeScale(ref, replicas);
}

async function sleepWorkload(
	ctx: ScaleContext,
	ref: WorkloadRef,
	group: Docker.ContainerInfo[],
	scaling: ScalingLabel,
	routing: WorkloadRouting | undefined,
	hooks: ScaleHooks,
): Promise<void> {
	if (!scaling.sleep || !routing) {
		throw new AppError(
			"BAD_REQUEST",
			`Workload ${ref.name} was not deployed to sleep, so it cannot be scaled to zero.`,
		);
	}
	const url = ctx.wakerUrl();
	if (!url) {
		throw new AppError(
			"CONFLICT",
			"This node's waker is not running, so a sleeping workload would have no one to answer for it.",
		);
	}
	await ctx.writeRouting(ref, routing, { kind: "waker", url });
	hooks.onProgress("Requests now go to the waker. Draining before the replicas stop.");
	await sleep(ctx.drainMs, hooks.signal);
	await Promise.all(group.map((c) => ctx.engine.stopContainer(c.Id)));
	await ctx.store.writeScale(ref, 0);
}

/**
 * Wake a sleeping workload to the count it was deployed to wake to. Returns false, changing nothing, when the
 * workload is not asleep: the waker calls this for every first request and must not disturb a running service.
 */
export async function wakeWorkload(
	ctx: ScaleContext,
	ref: WorkloadRef,
	hooks: ScaleHooks,
): Promise<boolean> {
	if ((await ctx.store.readScale(ref)) !== 0) return false;
	const group = servingGroup(await ctx.engine.listWorkloadContainers(ref));
	const scaling = parseScalingLabel(
		group.map((c) => c.Labels[DOCKER_LABELS.scaling]).find((l) => l !== undefined),
	);
	if (!scaling?.sleep) return false;
	await scaleWorkload(ctx, ref, scaling.sleep.wakeReplicas, hooks);
	return true;
}
