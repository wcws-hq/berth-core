import { appendAudit, deployment, deploymentLog, node, service, serviceRevision } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	type AgentHub,
	AppError,
	type DeployEngine,
	type DeploymentStatus,
	type DeployTrigger,
	type WorkloadStatus,
	WorkloadStatusSchema,
} from "@wcws/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { getAgentHub } from "../gateway/hub";
import { type CanaryOptions, defaultCanaryOptions } from "./canary";
import { loadServiceContext, workloadRef } from "./context";
import { publishDeploymentEvent } from "./events";
import type { PipelineDeps } from "./pipeline";
import { deployPreview, type OnPreviewRemoved, removePreview } from "./preview";
import {
	type EnqueueInput,
	enqueueDeployment,
	finish,
	isTerminal,
	type OnQueued,
	type Queued,
} from "./queue";
import { PENDING_OR_RUNNING, toQueueTrigger } from "./state";
import { DEFAULT_WORKER_OPTIONS, DeployWorker, type WorkerOptions } from "./worker";

const log = getLogger("deploy.engine");

const NODE_OP_TIMEOUT_MS = 2 * 60_000;
const STATUS_TIMEOUT_MS = 10_000;
const CANCEL_WAIT_MS = 15_000;

/** Live state of a service: what the DB says plus what the node reports right now. */
export type ServiceStatus = {
	serviceId: string;
	desiredState: "running" | "stopped";
	node: { id: string; name: string; status: string; online: boolean } | null;
	activeRevision: {
		id: string;
		number: number | null;
		deploymentId: string;
		image: string | null;
		deployedAt: string | null;
	} | null;
	latestDeployment: {
		id: string;
		status: DeploymentStatus;
		trigger: string;
		revisionId: string;
		error: string | null;
		queuedAt: string;
		finishedAt: string | null;
	} | null;
	runtime: {
		phase: WorkloadStatus["phase"];
		readyReplicas: number;
		desiredReplicas: number;
		message: string | null;
		revisionId: string | null;
		updatedAt: string;
	} | null;
	/** Why `runtime` is null although the service should be running. */
	runtimeNote: string | null;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The deploy engine: queues deployments, runs them on the worker and drives the lifecycle operations
 * (restart, stop, start, teardown, previews). Addressed by service id; callers acting for a user must
 * have checked that the service belongs to the user's organization.
 */
export class DeployService implements DeployEngine {
	private readonly worker: DeployWorker;

	constructor(
		private readonly deps: Deps,
		private readonly hubOf: () => AgentHub,
		workerOptions: WorkerOptions,
		readonly canary: CanaryOptions,
	) {
		const pipeline: PipelineDeps = {
			db: deps.db,
			keyring: deps.keyring,
			hub: hubOf,
			config: deps.config,
			canary,
		};
		this.worker = new DeployWorker(pipeline, workerOptions);
	}

	startWorker(): Promise<void> {
		return this.worker.start();
	}

	stopWorker(): Promise<void> {
		return this.worker.stop();
	}

	isRunning(): boolean {
		return this.worker.isRunning();
	}

	/** Whether the node's agent is connected right now. */
	isNodeOnline(nodeId: string): boolean {
		return this.hubOf().isOnline(nodeId);
	}

	/** Queue a deployment. `onQueued` runs in the same transaction (the caller's audit entry). */
	async queue(input: EnqueueInput, onQueued?: OnQueued): Promise<Queued> {
		const queued = await enqueueDeployment(
			this.deps.db,
			input,
			onQueued ?? systemAudit(input.trigger.kind),
		);
		if (!queued.deduped) {
			publishDeploymentEvent({
				organizationId: queued.organizationId,
				deploymentId: queued.deploymentId,
				serviceId: queued.serviceId,
				status: "queued",
				error: null,
				at: new Date().toISOString(),
			});
			this.worker.kick();
		}
		return queued;
	}

	async deploy(
		input: { serviceId: string; trigger: DeployTrigger },
		onQueued?: OnQueued,
	): Promise<{ deploymentId: string }> {
		const queued = await this.queue(
			{ serviceId: input.serviceId, trigger: toQueueTrigger(input.trigger) },
			onQueued,
		);
		return { deploymentId: queued.deploymentId };
	}

	/**
	 * Roll back to an earlier revision, the way Heroku does: the rollback writes a NEW revision that copies the
	 * target's spec, saves it as the service's spec and deploys it. The history stays linear, nothing is lost, and
	 * the saved spec keeps matching what runs, so the next deploy, hook, push or reconcile does not undo it.
	 * The new revision reuses the image the target last ran with (no rebuild).
	 */
	async rollback(
		input: { serviceId: string; toRevisionId: string; trigger: DeployTrigger },
		onQueued?: OnQueued,
	): Promise<{ deploymentId: string; revisionId: string; revision: number }> {
		const ctx = await loadServiceContext(this.deps.db, input.serviceId);
		const [revision] = await this.deps.db
			.select({
				id: serviceRevision.id,
				number: serviceRevision.number,
				nodeId: sql<string>`${serviceRevision.spec}->>'nodeId'`,
			})
			.from(serviceRevision)
			.where(
				and(
					eq(serviceRevision.id, input.toRevisionId),
					eq(serviceRevision.serviceId, input.serviceId),
					eq(serviceRevision.organizationId, ctx.organizationId),
				),
			)
			.limit(1);
		if (!revision) throw new AppError("NOT_FOUND", "Revision not found");
		const target = await this.lastSucceeded(
			ctx.organizationId,
			input.serviceId,
			input.toRevisionId,
		);
		if (!target) {
			throw new AppError(
				"BAD_REQUEST",
				"That revision never deployed successfully, so there is nothing to roll back to. Deploy a new revision instead.",
			);
		}
		const placedOn = ctx.svc.nodeId ?? ctx.svc.spec.nodeId;
		if (revision.nodeId !== placedOn) {
			throw new AppError(
				"BAD_REQUEST",
				`Revision ${revision.number} ran on a different node than the one the service runs on now. Move the service back to that node first, then roll back.`,
			);
		}
		if (revision.id === ctx.svc.currentRevisionId) {
			const active = await this.lastSucceeded(ctx.organizationId, input.serviceId);
			if (active?.revisionId === revision.id) {
				throw new AppError(
					"CONFLICT",
					`Revision ${revision.number} is already the saved and running revision, so there is nothing to roll back.`,
				);
			}
		}
		const queued = await this.queue(
			{
				serviceId: input.serviceId,
				trigger: { ...toQueueTrigger(input.trigger), kind: "rollback" },
				restoreRevisionId: input.toRevisionId,
			},
			onQueued,
		);
		return {
			deploymentId: queued.deploymentId,
			revisionId: queued.revisionId,
			revision: queued.revisionNumber,
		};
	}

	async restart(serviceId: string): Promise<void> {
		const ctx = await loadServiceContext(this.deps.db, serviceId);
		await this.assertIdle(serviceId, "restart");
		await this.hubOf().call(
			ctx.svc.nodeId ?? ctx.svc.spec.nodeId,
			{ kind: "workload.restart", ref: workloadRef(ctx) },
			{ timeoutMs: NODE_OP_TIMEOUT_MS },
		);
	}

	async stop(serviceId: string): Promise<void> {
		const ctx = await loadServiceContext(this.deps.db, serviceId);
		await this.assertIdle(serviceId, "stop");
		await this.hubOf().call(
			ctx.svc.nodeId ?? ctx.svc.spec.nodeId,
			{ kind: "workload.stop", ref: workloadRef(ctx) },
			{ timeoutMs: NODE_OP_TIMEOUT_MS },
		);
		await this.deps.db
			.update(service)
			.set({ desiredState: "stopped", updatedAt: new Date() })
			.where(and(eq(service.id, serviceId), eq(service.organizationId, ctx.organizationId)));
	}

	/** Redeploy the revision that last ran successfully (or deploy the current spec if none ever did). */
	async start(serviceId: string, onQueued?: OnQueued): Promise<{ deploymentId: string }> {
		const ctx = await loadServiceContext(this.deps.db, serviceId);
		const active = await this.lastSucceeded(ctx.organizationId, serviceId);
		const queued = await this.queue(
			{
				serviceId,
				trigger: { kind: active ? "restart" : "manual", userId: null, commit: null },
				...(active ? { revisionId: active.revisionId } : {}),
			},
			onQueued,
		);
		await this.deps.db
			.update(service)
			.set({ desiredState: "running", updatedAt: new Date() })
			.where(and(eq(service.id, serviceId), eq(service.organizationId, ctx.organizationId)));
		return { deploymentId: queued.deploymentId };
	}

	async teardown(
		serviceId: string,
		opts: { purgeVolumes: boolean; force?: boolean },
	): Promise<void> {
		const ctx = await loadServiceContext(this.deps.db, serviceId);
		await this.cancelAll(serviceId);
		const nodeId = ctx.svc.nodeId ?? ctx.svc.spec.nodeId;
		if (opts.force && !this.hubOf().isOnline(nodeId)) {
			log.warn({ serviceId, nodeId }, "node is offline; the workload was not removed from it");
		} else {
			await this.hubOf().call(
				nodeId,
				{ kind: "workload.remove", ref: workloadRef(ctx), purgeVolumes: opts.purgeVolumes },
				{ timeoutMs: NODE_OP_TIMEOUT_MS },
			);
		}
		await this.deps.db
			.update(service)
			.set({ desiredState: "stopped", updatedAt: new Date() })
			.where(and(eq(service.id, serviceId), eq(service.organizationId, ctx.organizationId)));
	}

	async cancel(deploymentId: string): Promise<void> {
		const row = (
			await this.deps.db.select().from(deployment).where(eq(deployment.id, deploymentId)).limit(1)
		)[0];
		if (!row) throw new AppError("NOT_FOUND", "Deployment not found");
		if (isTerminal(row.status)) {
			throw new AppError("CONFLICT", `The deployment already finished (${row.status}).`);
		}
		// A deployment running here records its own cancellation once the pipeline unwinds.
		if (this.worker.abort(deploymentId)) return;
		if (await finish(this.deps.db, row, "cancelled", null)) {
			await this.deps.db.insert(deploymentLog).values({
				organizationId: row.organizationId,
				deploymentId: row.id,
				stream: "system",
				line: "Cancelled before it started.",
			});
		}
	}

	deployPreview(
		input: {
			serviceId: string;
			pullRequest: number;
			ref: string;
			commit?: string;
			trigger: DeployTrigger;
		},
		onQueued?: OnQueued,
	): Promise<{ deploymentId: string; serviceId: string }> {
		return deployPreview(this, this.deps.db, input, onQueued);
	}

	removePreview(
		input: { serviceId: string; pullRequest: number },
		onRemoved?: OnPreviewRemoved,
	): Promise<void> {
		return removePreview(this, this.deps.db, input, onRemoved);
	}

	async status(serviceId: string): Promise<ServiceStatus> {
		const { db } = this.deps;
		const ctx = await loadServiceContext(db, serviceId);
		const nodeId = ctx.svc.nodeId ?? ctx.svc.spec.nodeId;
		const [nodeRow] = await db
			.select()
			.from(node)
			.where(and(eq(node.id, nodeId), eq(node.organizationId, ctx.organizationId)))
			.limit(1);
		const online = this.hubOf().isOnline(nodeId);
		const active = await this.lastSucceeded(ctx.organizationId, serviceId);
		const activeRevision = active
			? (
					await db
						.select({ number: serviceRevision.number })
						.from(serviceRevision)
						.where(eq(serviceRevision.id, active.revisionId))
						.limit(1)
				)[0]
			: undefined;
		const [latest] = await db
			.select()
			.from(deployment)
			.where(eq(deployment.serviceId, serviceId))
			.orderBy(desc(deployment.createdAt), desc(deployment.id))
			.limit(1);

		let runtime: ServiceStatus["runtime"] = null;
		let runtimeNote: string | null = null;
		if (!online) runtimeNote = "The node is offline.";
		else {
			try {
				const data = await this.hubOf().call(
					nodeId,
					{ kind: "workload.status", refs: [workloadRef(ctx)] },
					{ timeoutMs: STATUS_TIMEOUT_MS },
				);
				const statuses = WorkloadStatusSchema.array().safeParse(data);
				const mine = statuses.success
					? statuses.data.find((s) => s.workloadId === serviceId)
					: undefined;
				if (mine) {
					runtime = {
						phase: mine.phase,
						readyReplicas: mine.readyReplicas,
						desiredReplicas: mine.desiredReplicas,
						message: mine.message ?? null,
						revisionId: mine.revisionId ?? null,
						updatedAt: mine.updatedAt,
					};
				} else runtimeNote = "The node does not know this workload.";
			} catch (err) {
				runtimeNote = err instanceof AppError ? err.message : "The node could not be asked.";
			}
		}
		return {
			serviceId,
			desiredState: ctx.svc.desiredState === "stopped" ? "stopped" : "running",
			node: nodeRow ? { id: nodeRow.id, name: nodeRow.name, status: nodeRow.status, online } : null,
			activeRevision: active
				? {
						id: active.revisionId,
						number: activeRevision?.number ?? null,
						deploymentId: active.id,
						image: active.image,
						deployedAt: active.finishedAt?.toISOString() ?? null,
					}
				: null,
			latestDeployment: latest
				? {
						id: latest.id,
						status: latest.status as DeploymentStatus,
						trigger: latest.trigger,
						revisionId: latest.revisionId,
						error: latest.error,
						queuedAt: latest.queuedAt.toISOString(),
						finishedAt: latest.finishedAt?.toISOString() ?? null,
					}
				: null,
			runtime,
			runtimeNote,
		};
	}

	/** Most recent successful deployment of the service, optionally of one revision. */
	async lastSucceeded(organizationId: string, serviceId: string, revisionId?: string) {
		const [row] = await this.deps.db
			.select()
			.from(deployment)
			.where(
				and(
					eq(deployment.organizationId, organizationId),
					eq(deployment.serviceId, serviceId),
					eq(deployment.status, "succeeded"),
					revisionId ? eq(deployment.revisionId, revisionId) : undefined,
				),
			)
			.orderBy(desc(deployment.finishedAt), desc(deployment.id))
			.limit(1);
		return row;
	}

	private async assertIdle(serviceId: string, what: string): Promise<void> {
		const [busy] = await this.deps.db
			.select({ id: deployment.id })
			.from(deployment)
			.where(
				and(
					eq(deployment.serviceId, serviceId),
					inArray(deployment.status, [...PENDING_OR_RUNNING]),
				),
			)
			.limit(1);
		if (busy) {
			throw new AppError(
				"CONFLICT",
				`A deployment is in progress; wait for it before you ${what}.`,
			);
		}
	}

	/** Cancel everything pending or running for the service and wait until it has unwound. */
	private async cancelAll(serviceId: string): Promise<void> {
		const pending = await this.deps.db
			.select({ id: deployment.id })
			.from(deployment)
			.where(
				and(
					eq(deployment.serviceId, serviceId),
					inArray(deployment.status, [...PENDING_OR_RUNNING]),
				),
			);
		for (const { id } of pending) {
			try {
				await this.cancel(id);
			} catch (err) {
				if (!(err instanceof AppError && err.code === "CONFLICT")) throw err;
			}
		}
		const deadline = Date.now() + CANCEL_WAIT_MS;
		while (Date.now() < deadline) {
			const [busy] = await this.deps.db
				.select({ id: deployment.id })
				.from(deployment)
				.where(
					and(
						eq(deployment.serviceId, serviceId),
						inArray(deployment.status, [...PENDING_OR_RUNNING]),
					),
				)
				.limit(1);
			if (!busy) return;
			await sleep(100);
		}
		throw new AppError("CONFLICT", "A deployment is still stopping. Try again in a moment.");
	}
}

/** Audit entry for a deployment queued by something other than a signed-in user (webhooks, previews, starts). */
function systemAudit(kind: string): OnQueued {
	return async (tx, queued) => {
		// Templates audit themselves as `template.deploy`.
		if (kind === "template") return;
		await appendAudit(tx, {
			organizationId: queued.organizationId,
			actorType: "system",
			action: kind === "rollback" ? "service.rollback" : "service.deploy",
			resourceType: "service",
			resourceId: queued.serviceId,
			resourceName: queued.serviceName,
			metadata: {
				trigger: kind,
				deploymentId: queued.deploymentId,
				revision: queued.revisionNumber,
			},
		});
	};
}

let current: DeployService | null = null;

export type StartOptions = {
	hub?: () => AgentHub;
	worker?: Partial<WorkerOptions>;
	/** Clock, statistics source and pacing of the canary decision loop; tests drive a fake clock. */
	canary?: Partial<CanaryOptions>;
};

/** Create the engine and start its worker. Call once at startup, after the gateway is installed. */
export async function startDeployEngine(
	deps: Deps,
	options: StartOptions = {},
): Promise<DeployService> {
	await stopDeployEngine();
	const engine = new DeployService(
		deps,
		options.hub ?? getAgentHub,
		{ ...DEFAULT_WORKER_OPTIONS, ...options.worker },
		{ ...defaultCanaryOptions(deps.db), ...options.canary },
	);
	await engine.startWorker();
	current = engine;
	log.info({}, "deploy engine started");
	return engine;
}

export async function stopDeployEngine(): Promise<void> {
	const engine = current;
	current = null;
	await engine?.stopWorker();
}

/** The running engine, for webhooks, templates, databases and the deployment procedures. */
export function getDeployEngine(): DeployService {
	if (!current) throw new AppError("INTERNAL", "The deploy engine is not running.");
	return current;
}

export function deployEngineRunning(): boolean {
	return current?.isRunning() ?? false;
}
