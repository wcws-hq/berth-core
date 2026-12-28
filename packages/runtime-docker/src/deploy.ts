import { getLogger } from "@wcws/logger";
import { LABELS, scopeName } from "@wcws/runtime";
import {
	AppError,
	type DesiredWorkload,
	isReservedNetworkName,
	type WorkloadRef,
} from "@wcws/shared";
import type Docker from "dockerode";
import { DOCKER_LABELS } from "./constants";
import {
	buildContainerOptions,
	hasPublishedPorts,
	isRouted,
	refOf,
	workloadConfigHash,
} from "./container-spec";
import { type Engine, errorMessage, sleep, throwIfAborted } from "./engine";
import { type GateTarget, monitorHealthy, waitHealthy } from "./health";
import { parseRoutingLabel } from "./labels";
import { redactSecrets } from "./redact";
import type { RoutingTargets } from "./traefik";

const log = getLogger("runtime-docker");

/** What the rollout needs from the runtime to change traffic routing. */
export interface RoutingControl {
	/** Point the workload's routers at `targets`. */
	route(desired: DesiredWorkload, targets: RoutingTargets): Promise<void>;
	/** Rebuild routing from the labels of already running containers (rollback, restart). */
	restore(ref: WorkloadRef, containers: Docker.ContainerInfo[]): Promise<void>;
	clear(ref: WorkloadRef): Promise<void>;
	/**
	 * After a rollout that failed with nothing running: a workload that was asleep goes back to its waker, any other
	 * loses its routing.
	 */
	restoreIdle(ref: WorkloadRef): Promise<void>;
}

export type RolloutDeps = {
	engine: Engine;
	routing: RoutingControl;
	/** Records (or forgets) which revision is the held canary of a workload. */
	canaryMarker: {
		write(ref: WorkloadRef, revisionId: string): Promise<void>;
		clear(ref: WorkloadRef): Promise<void>;
	};
	drainMs: number;
	stableMs: number;
};

/** The revision the running containers belong to (the first one when leftovers of several revisions run). */
function stableRevisionOf(running: Docker.ContainerInfo[]): string {
	return running[0]?.Labels[LABELS.revision] ?? "";
}

/** Containers of the held canary and of everything else (the stable revision), by the canary's revision id. */
export function splitCanary(
	containers: Docker.ContainerInfo[],
	canaryRevisionId: string,
): { canary: Docker.ContainerInfo[]; stable: Docker.ContainerInfo[] } {
	return {
		canary: containers.filter((c) => c.Labels[LABELS.revision] === canaryRevisionId),
		stable: containers.filter((c) => c.Labels[LABELS.revision] !== canaryRevisionId),
	};
}

/** Makes containers resolvable by the workload name on the environment network. */
export async function activateReplicas(
	engine: Engine,
	scope: string,
	workloadName: string,
	ids: string[],
): Promise<void> {
	const network = engine.docker.getNetwork(scope);
	await Promise.all(
		ids.map(async (id) => {
			const info = await engine.docker.getContainer(id).inspect();
			if (info.NetworkSettings.Networks[scope]?.Aliases?.includes(workloadName)) return;
			await network.disconnect({ Container: id });
			await network.connect({ Container: id, EndpointConfig: { Aliases: [workloadName] } });
		}),
	);
}

export type Replica = { id: string; name: string; index: number };

export function nameOf(c: Docker.ContainerInfo): string {
	const raw = c.Names[0] ?? c.Id;
	return raw.startsWith("/") ? raw.slice(1) : raw;
}

export function replicaIndexOf(c: Docker.ContainerInfo): number {
	return Number(c.Labels[LABELS.replica] ?? "0");
}

/** Replicas per batch for the rolling strategy: one at a time up to 5 replicas, then 20% batches. */
export function rollingBatchSize(replicas: number): number {
	return Math.max(1, Math.ceil(replicas / 5));
}

/**
 * Attach a new container to the extra networks of its spec, before it starts. The names were checked by policy; they
 * are checked once more here, so a platform network can never be joined whatever reached this point.
 */
export async function joinExtraNetworks(
	docker: Docker,
	containerId: string,
	containerName: string,
	spec: Pick<DesiredWorkload["spec"], "extraNetworks">,
): Promise<void> {
	for (const network of spec.extraNetworks) {
		if (isReservedNetworkName(network)) {
			throw new AppError("POLICY_VIOLATION", `${network} is a platform or engine network.`);
		}
		try {
			await docker.getNetwork(network).connect({ Container: containerId });
		} catch (err) {
			throw new AppError(
				"RUNTIME_ERROR",
				`Container ${containerName} could not join network ${network}: ${errorMessage(err)}. The network must already exist on this node.`,
			);
		}
	}
}

function describeError(err: unknown, secretValues: string[]): string {
	return redactSecrets(errorMessage(err), secretValues);
}

/**
 * One `apply()` call. Keeps track of what it created so a failure can undo exactly that and
 * leave the previous revision serving.
 */
export class Rollout {
	private readonly ref: WorkloadRef;
	private readonly scope: string;
	private readonly routed: boolean;
	private readonly created: Replica[] = [];
	private readonly stoppedOld: string[] = [];
	private sameOk = new Map<number, Docker.ContainerInfo>();
	private previous: Docker.ContainerInfo[] = [];
	private surplus: Docker.ContainerInfo[] = [];

	constructor(
		private readonly deps: RolloutDeps,
		private readonly desired: DesiredWorkload,
		private readonly progress: (message: string) => void,
		private readonly signal: AbortSignal,
		private readonly secretValues: string[],
	) {
		this.ref = refOf(desired);
		this.scope = scopeName(this.ref);
		this.routed = isRouted(desired.spec);
	}

	private get strategy() {
		return this.desired.spec.strategy;
	}

	private get engine() {
		return this.deps.engine;
	}

	/** Resolves with `heldCanary` when the rollout stopped at a healthy canary that receives no traffic. */
	async run(): Promise<{ heldCanary: boolean }> {
		await this.classify();
		const oldRunning = this.previous.filter((c) => c.State === "running");
		let heldCanary = false;
		try {
			// A published host port can only be bound by one container, so the old replica must stop first.
			if (
				oldRunning.length === 0 ||
				this.strategy.type === "recreate" ||
				hasPublishedPorts(this.desired.spec)
			) {
				await this.recreate(oldRunning);
			} else if (this.strategy.type === "rolling") {
				await this.rolling(oldRunning);
			} else if (this.strategy.type === "bluegreen") {
				await this.blueGreen(oldRunning);
			} else if (this.strategy.slo !== undefined && this.routed) {
				await this.canaryHold(oldRunning);
				heldCanary = true;
			} else {
				await this.canary(oldRunning);
			}
		} catch (err) {
			await this.fail(err, oldRunning);
		}
		if (!heldCanary) await this.finish(oldRunning);
		return { heldCanary };
	}

	/* ------------------------------------------------------------ classification */

	private async classify(): Promise<void> {
		const hash = workloadConfigHash(this.desired);
		const wanted = this.desired.spec.replicas;
		const listing = await this.engine.listWorkloadContainers(this.ref);
		const same = listing.filter((c) => c.Labels[LABELS.revision] === this.desired.revisionId);
		this.previous = listing.filter((c) => c.Labels[LABELS.revision] !== this.desired.revisionId);

		const drifted = same.filter((c) => c.Labels[DOCKER_LABELS.configHash] !== hash);
		if (drifted.length > 0) {
			// Same revision id but different container config: names collide, so these cannot coexist.
			this.progress("Revision configuration changed since the last run, replacing its containers.");
			await Promise.all(drifted.map((c) => this.engine.removeContainer(c.Id)));
		}
		for (const c of same) {
			if (c.Labels[DOCKER_LABELS.configHash] !== hash) continue;
			if (replicaIndexOf(c) >= wanted) this.surplus.push(c);
			else this.sameOk.set(replicaIndexOf(c), c);
		}
	}

	/* ------------------------------------------------------------ replicas */

	private target(r: Replica): GateTarget {
		return { id: r.id, name: r.name, network: this.scope };
	}

	private async ensureReplica(index: number): Promise<Replica> {
		const existing = this.sameOk.get(index);
		if (existing) {
			await this.engine.startContainer(existing.Id);
			return { id: existing.Id, name: nameOf(existing), index };
		}
		const options = buildContainerOptions(this.desired, index);
		const container = await this.engine.docker.createContainer(options);
		const replica: Replica = { id: container.id, name: options.name ?? container.id, index };
		this.created.push(replica);
		await joinExtraNetworks(this.engine.docker, container.id, replica.name, this.desired.spec);
		try {
			await container.start();
		} catch (err) {
			throw new AppError(
				"RUNTIME_ERROR",
				`Container ${replica.name} failed to start: ${describeError(err, this.secretValues)}`,
			);
		}
		return replica;
	}

	private async startReplicas(indices: number[]): Promise<Replica[]> {
		throwIfAborted(this.signal);
		return Promise.all(indices.map((i) => this.ensureReplica(i)));
	}

	private async gate(replicas: Replica[]): Promise<void> {
		const local = new AbortController();
		const onAbort = () => local.abort();
		this.signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.all(
				replicas.map(async (r) => {
					try {
						await waitHealthy(
							this.engine,
							this.target(r),
							this.desired.spec.health,
							local.signal,
							this.deps.stableMs,
						);
					} catch (err) {
						local.abort();
						throw err;
					}
				}),
			);
		} catch (err) {
			throwIfAborted(this.signal);
			// Prefer the root cause over the AbortErrors it triggered in sibling replicas.
			throw err;
		} finally {
			this.signal.removeEventListener("abort", onAbort);
		}
	}

	/** Makes the replica resolvable by the workload name on the environment network. */
	private activate(replicas: Replica[]): Promise<void> {
		return activateReplicas(
			this.engine,
			this.scope,
			this.ref.name,
			replicas.map((r) => r.id),
		);
	}

	private allIndices(): number[] {
		return Array.from({ length: this.desired.spec.replicas }, (_, i) => i);
	}

	private async route(targets: RoutingTargets): Promise<void> {
		throwIfAborted(this.signal);
		if (this.routed) await this.deps.routing.route(this.desired, targets);
		else await this.deps.routing.clear(this.ref);
	}

	private async drain(): Promise<void> {
		this.progress(`Draining the previous revision for ${Math.round(this.deps.drainMs / 1000)}s.`);
		await sleep(this.deps.drainMs, this.signal);
	}

	/* ------------------------------------------------------------ strategies */

	private async recreate(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		if (oldRunning.length > 0) {
			this.progress(
				`Stopping ${oldRunning.length} replica(s) of the previous revision (recreate).`,
			);
			await this.deps.routing.clear(this.ref);
			// Stopped, not removed: the previous revision is restarted if the new one fails.
			await Promise.all(
				oldRunning.map(async (c) => {
					await this.engine.stopContainer(c.Id);
					this.stoppedOld.push(c.Id);
				}),
			);
		}
		this.progress(`Starting ${this.desired.spec.replicas} replica(s).`);
		const replicas = await this.startReplicas(this.allIndices());
		this.progress("Waiting for replicas to become healthy.");
		await this.gate(replicas);
		await this.activate(replicas);
		await this.route({ kind: "single", servers: replicas.map((r) => r.name) });
	}

	private async rolling(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		const oldNames = oldRunning.map(nameOf);
		const ready: Replica[] = [];
		const batch = rollingBatchSize(this.desired.spec.replicas);
		const indices = this.allIndices();
		for (let from = 0; from < indices.length; from += batch) {
			const slice = indices.slice(from, from + batch);
			this.progress(
				`Rolling out replicas ${slice.map((i) => i + 1).join(", ")} of ${indices.length}.`,
			);
			const replicas = await this.startReplicas(slice);
			await this.gate(replicas);
			await this.activate(replicas);
			ready.push(...replicas);
			await this.route({ kind: "single", servers: [...oldNames, ...ready.map((r) => r.name)] });
		}
		await this.route({ kind: "single", servers: ready.map((r) => r.name) });
		await this.drainIfServing(oldRunning);
	}

	private async blueGreen(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		this.progress(
			`Starting the new revision alongside the current one (${this.desired.spec.replicas} replica(s)).`,
		);
		const replicas = await this.startReplicas(this.allIndices());
		this.progress("Waiting for the new revision to become healthy.");
		await this.gate(replicas);
		await this.activate(replicas);
		this.progress("New revision is healthy, switching traffic.");
		await this.route({ kind: "single", servers: replicas.map((r) => r.name) });
		await this.drainIfServing(oldRunning);
	}

	/**
	 * Stepped canary (`strategy.slo`): the full replica set of the new revision starts next to the old one, is
	 * health gated and gets routing at 0%. Nothing here promotes it; the caller moves the weight with
	 * `canarySetWeight` and ends the rollout with `canaryPromote` or `canaryAbort`. The canary replicas are
	 * not given the workload's network alias, so only the proxy can reach them until they are promoted.
	 */
	private async canaryHold(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		const count = this.desired.spec.replicas;
		this.progress(
			`Starting ${count} canary replica(s) next to the ${oldRunning.length} running replica(s) of the current revision.`,
		);
		const replicas = await this.startReplicas(this.allIndices());
		this.progress("Waiting for the canary to become healthy.");
		await this.gate(replicas);
		await this.deps.canaryMarker.write(this.ref, this.desired.revisionId);
		await this.route({
			kind: "canary",
			stable: oldRunning.map(nameOf),
			canary: replicas.map((r) => r.name),
			canaryPercent: 0,
			stableRevisionId: stableRevisionOf(oldRunning),
			canaryRevisionId: this.desired.revisionId,
		});
		this.progress("The canary is healthy and receives no traffic yet.");
	}

	private async canary(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		const { canaryPercent, healthGateSec } = this.strategy;
		this.progress("Starting the canary replica.");
		const [canary] = await this.startReplicas([0]);
		if (!canary) throw new AppError("RUNTIME_ERROR", "No canary replica was created.");
		await this.gate([canary]);
		await this.route({
			kind: "canary",
			stable: oldRunning.map(nameOf),
			canary: [canary.name],
			canaryPercent,
			stableRevisionId: stableRevisionOf(oldRunning),
			canaryRevisionId: this.desired.revisionId,
		});
		this.progress(`Canary receives ${canaryPercent}% of traffic. Observing for ${healthGateSec}s.`);
		await monitorHealthy(
			this.engine,
			this.target(canary),
			this.desired.spec.health,
			healthGateSec * 1000,
			this.signal,
		);

		this.progress("Canary is healthy, promoting the new revision.");
		const rest = this.allIndices().slice(1);
		const others = await this.startReplicas(rest);
		await this.gate(others);
		const all = [canary, ...others];
		await this.activate(all);
		await this.route({ kind: "single", servers: all.map((r) => r.name) });
		await this.drainIfServing(oldRunning);
	}

	private async drainIfServing(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		const oldWasRouted = oldRunning.some(
			(c) => parseRoutingLabel(c.Labels[DOCKER_LABELS.routing]) !== undefined,
		);
		if (this.routed || oldWasRouted) await this.drain();
	}

	/* ------------------------------------------------------------ outcome */

	private async fail(err: unknown, oldRunning: Docker.ContainerInfo[]): Promise<never> {
		const cancelled = this.signal.aborted;
		const reason = (
			cancelled ? "the deployment was cancelled" : describeError(err, this.secretValues)
		).replace(/[.\s]+$/, "");
		const revision = this.desired.revisionId;
		const undo = cancelled || this.strategy.autoRollback;
		let outcome: string;
		if (undo) {
			this.progress(`Revision ${revision} failed (${reason}). Rolling back.`);
			const problems = await this.rollback(oldRunning);
			outcome =
				oldRunning.length > 0
					? "The previous revision is still serving."
					: "There was no previous revision, the new containers were removed.";
			if (problems.length > 0) outcome += ` Cleanup problems: ${problems.join("; ")}.`;
		} else {
			outcome =
				"Automatic rollback is disabled, so the failed containers were left in place for inspection.";
		}
		log.warn({ workloadId: this.ref.workloadId, revision, reason }, "rollout failed");
		throw new AppError(
			"RUNTIME_ERROR",
			`Deployment of revision ${revision} failed: ${reason}. ${outcome}`,
		);
	}

	private async rollback(oldRunning: Docker.ContainerInfo[]): Promise<string[]> {
		const problems: string[] = [];
		const attempt = async (what: string, fn: () => Promise<unknown>) => {
			try {
				await fn();
			} catch (err) {
				problems.push(`${what}: ${describeError(err, this.secretValues)}`);
			}
		};
		await Promise.all(
			this.created.map((r) => attempt(`remove ${r.name}`, () => this.engine.removeContainer(r.id))),
		);
		await Promise.all(
			this.stoppedOld.map((id) =>
				attempt("restart previous replica", () => this.engine.startContainer(id)),
			),
		);
		if (oldRunning.length > 0) {
			await attempt("restore routing", async () => {
				const refreshed = await this.engine.listWorkloadContainers(this.ref);
				const serving = refreshed.filter(
					(c) => oldRunning.some((o) => o.Id === c.Id) && c.State === "running",
				);
				await this.deps.routing.restore(this.ref, serving);
			});
		} else {
			await attempt("restore idle routing", () => this.deps.routing.restoreIdle(this.ref));
		}
		await attempt("clear the canary marker", () => this.deps.canaryMarker.clear(this.ref));
		return problems;
	}

	/** Success path: retire everything that is not part of the new revision. */
	private async finish(oldRunning: Docker.ContainerInfo[]): Promise<void> {
		const retire = [...this.previous, ...this.surplus];
		if (retire.length > 0) {
			this.progress(`Removing ${retire.length} container(s) of previous revisions.`);
		}
		// The new revision is already live, so a stuck old container must not fail the deployment.
		await Promise.all(
			retire.map(async (c) => {
				try {
					if (oldRunning.some((o) => o.Id === c.Id) && !this.stoppedOld.includes(c.Id)) {
						await this.engine.stopContainer(c.Id);
					}
					await this.engine.removeContainer(c.Id);
				} catch (err) {
					const reason = describeError(err, this.secretValues);
					log.warn(
						{ container: nameOf(c), reason },
						"could not remove a container of a previous revision",
					);
					this.progress(`Could not remove ${nameOf(c)}: ${reason}`);
				}
			}),
		);
		await this.deps.canaryMarker.clear(this.ref);
	}
}
