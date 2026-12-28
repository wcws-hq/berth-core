import {
	type Database,
	deployment,
	deploymentLog,
	service,
	serviceRevision,
	type Tx,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type CanaryState,
	CanaryStateSchema,
	DEPLOYMENT_TERMINAL,
	type DeploymentStatus,
	isCanaryActive,
	isLocalImage,
	newId,
	type ServiceSpec,
} from "@wcws/shared";
import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNotNull,
	lt,
	max,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { pgCode } from "../../errors";
import { found } from "../../util";
import { serviceKind, specHash } from "../service/service";
import { getOrgPolicy } from "../settings/service";
import { publishDeploymentEvent } from "./events";
import {
	DUPLICATE_WINDOW_MS,
	IN_FLIGHT,
	PENDING_OR_RUNNING,
	type QueueTrigger,
	REUSE_TRIGGERS,
} from "./state";

const log = getLogger("deploy.queue");

export type DeploymentRow = typeof deployment.$inferSelect;
type RevisionRow = typeof serviceRevision.$inferSelect;

export type EnqueueInput = {
	serviceId: string;
	trigger: QueueTrigger;
	/** Redeploy this existing revision instead of snapshotting the current spec. */
	revisionId?: string;
	/**
	 * Roll back to this revision: the next revision becomes a copy of its spec, the service is saved at that
	 * spec, and the copy is deployed. A revision that already is the saved one is deployed as it is.
	 */
	restoreRevisionId?: string;
	note?: string;
	/** Build without the layer cache. Only a deployment that builds reads it. */
	noCache?: boolean;
};

export type Queued = {
	deploymentId: string;
	organizationId: string;
	serviceId: string;
	serviceName: string;
	revisionId: string;
	revisionNumber: number;
	/** True when an identical pending deployment already existed and was returned instead. */
	deduped: boolean;
	/** Number of the revision a rollback copied; absent for every other deployment. */
	restoredFrom?: number;
};

/** Runs inside the enqueue transaction, so the audit entry commits together with the deployment. */
export type OnQueued = (tx: Tx, queued: Queued) => Promise<void>;

/**
 * Snapshot the service spec into an immutable revision (unless the latest revision already holds
 * exactly this spec) and queue a deployment of it. The service row is locked for the duration, which
 * serialises concurrent callers: revision numbers stay gap-free and the queue order is the lock order.
 */
export async function enqueueDeployment(
	db: Database,
	input: EnqueueInput,
	onQueued: OnQueued,
): Promise<Queued> {
	return db.transaction(async (tx) => {
		const [svc] = await tx
			.select()
			.from(service)
			.where(eq(service.id, input.serviceId))
			.for("update");
		const row = found(svc, "Service");
		const orgId = row.organizationId;
		const revisionRows = (where: SQL): Promise<RevisionRow[]> =>
			tx
				.select()
				.from(serviceRevision)
				.where(and(eq(serviceRevision.organizationId, orgId), where))
				.limit(1);

		const nextNumber = async (): Promise<number> =>
			((
				await tx
					.select({ n: max(serviceRevision.number) })
					.from(serviceRevision)
					.where(eq(serviceRevision.serviceId, row.id))
			)[0]?.n ?? 0) + 1;

		let revision: RevisionRow;
		let restoredFrom: number | undefined;
		if (input.restoreRevisionId) {
			const target = found(
				(await revisionRows(eq(serviceRevision.id, input.restoreRevisionId)))[0],
				"Revision",
			);
			if (target.serviceId !== row.id) throw new AppError("NOT_FOUND", "Revision not found");
			if (target.id === row.currentRevisionId) revision = target;
			else {
				const [inserted] = await tx
					.insert(serviceRevision)
					.values({
						id: newId("rev"),
						organizationId: orgId,
						serviceId: row.id,
						number: await nextNumber(),
						spec: target.spec,
						specHash: specHash(target.spec),
						note: `Rolled back to revision ${target.number}`,
						restoredFromId: target.id,
						createdBy: input.trigger.userId,
					})
					.returning();
				revision = found(inserted, "Revision");
				restoredFrom = target.number;
				// The saved state becomes the rolled-back state, so a later deploy, hook or push keeps it.
				await tx
					.update(service)
					.set({
						spec: target.spec,
						kind: serviceKind(target.spec),
						currentRevisionId: revision.id,
						updatedAt: new Date(),
					})
					.where(eq(service.id, row.id));
			}
		} else if (input.revisionId) {
			revision = found(
				(await revisionRows(eq(serviceRevision.id, input.revisionId)))[0],
				"Revision",
			);
			if (revision.serviceId !== row.id) throw new AppError("NOT_FOUND", "Revision not found");
		} else {
			const hash = specHash(row.spec);
			const current = row.currentRevisionId
				? (await revisionRows(eq(serviceRevision.id, row.currentRevisionId)))[0]
				: undefined;
			if (current && current.specHash === hash) revision = current;
			else {
				const [inserted] = await tx
					.insert(serviceRevision)
					.values({
						id: newId("rev"),
						organizationId: orgId,
						serviceId: row.id,
						number: await nextNumber(),
						spec: row.spec,
						specHash: hash,
						note: input.note ?? "Deploy",
						createdBy: input.trigger.userId,
					})
					.returning();
				revision = found(inserted, "Revision");
				await tx
					.update(service)
					.set({ currentRevisionId: revision.id, updatedAt: new Date() })
					.where(eq(service.id, row.id));
			}
		}

		const base = {
			organizationId: orgId,
			serviceId: row.id,
			serviceName: row.name,
			revisionId: revision.id,
			revisionNumber: revision.number,
			...(restoredFrom === undefined ? {} : { restoredFrom }),
		};

		const twin = (
			await tx
				.select({ id: deployment.id })
				.from(deployment)
				.where(
					and(
						eq(deployment.serviceId, row.id),
						eq(deployment.revisionId, revision.id),
						eq(deployment.noCache, input.noCache === true),
						inArray(deployment.status, [...PENDING_OR_RUNNING]),
						gt(
							deployment.createdAt,
							sql`clock_timestamp() - (${DUPLICATE_WINDOW_MS} * interval '1 millisecond')`,
						),
					),
				)
				.limit(1)
		)[0];
		if (twin) return { ...base, deploymentId: twin.id, deduped: true };

		const id = newId("dep");
		await tx.insert(deployment).values({
			id,
			organizationId: orgId,
			serviceId: row.id,
			revisionId: revision.id,
			status: "queued",
			noCache: input.noCache === true,
			trigger: input.trigger.kind,
			triggeredBy: input.trigger.userId,
			commitSha: input.trigger.commit,
			// clock_timestamp, not now(): the transaction start time would let a later caller sort first.
			queuedAt: sql`clock_timestamp()`,
		});
		await tx.insert(deploymentLog).values({
			organizationId: orgId,
			deploymentId: id,
			stream: "system",
			line: `Queued revision ${revision.number} (${input.trigger.kind}${restoredFrom === undefined ? "" : `, copy of revision ${restoredFrom}`}).`,
		});
		const queued: Queued = { ...base, deploymentId: id, deduped: false };
		await onQueued(tx, queued);
		return queued;
	});
}

/** What the worker will do for a claimed deployment. */
type Plan = {
	build: boolean;
	scan: boolean;
	/** Image of an earlier successful run of this revision that a rollback or start redeploys as is. */
	reuseImage: string | null;
	spec: ServiceSpec;
	revisionNumber: number;
	firstStage: DeploymentStatus;
};

export type Claimed = { row: DeploymentRow; plan: Plan };

/** Longest chain of rollbacks of rollbacks that image lookup follows. */
const MAX_RESTORE_HOPS = 8;

/**
 * The image an earlier run of this revision left behind. An image built on a node exists only there,
 * so it is reused only when the revision targets that same node; otherwise the caller rebuilds.
 * A revision a rollback created has not run yet: it follows the revision it copied, whose spec (and so
 * node) is the same.
 */
async function knownImage(tx: Tx, revision: RevisionRow): Promise<string | null> {
	let source: RevisionRow | undefined = revision;
	for (let hops = 0; source && hops < MAX_RESTORE_HOPS; hops++) {
		const image = await imageOfRevision(tx, source, revision.spec.nodeId);
		if (image) return image;
		const parent: string | null = source.restoredFromId;
		source = parent
			? (await tx.select().from(serviceRevision).where(eq(serviceRevision.id, parent)).limit(1))[0]
			: undefined;
	}
	return null;
}

async function imageOfRevision(
	tx: Tx,
	revision: RevisionRow,
	nodeId: string,
): Promise<string | null> {
	const ran = (
		await tx
			.select({ image: deployment.image, nodeId: deployment.nodeId })
			.from(deployment)
			.where(
				and(
					eq(deployment.revisionId, revision.id),
					eq(deployment.status, "succeeded"),
					isNotNull(deployment.image),
				),
			)
			.orderBy(sql`${deployment.finishedAt} desc nulls last`)
			.limit(1)
	)[0];
	if (ran?.image) {
		return isLocalImage(ran.image) && ran.nodeId !== nodeId ? null : ran.image;
	}
	return revision.image && !isLocalImage(revision.image) ? revision.image : null;
}

/**
 * Take the oldest queued deployment whose service has nothing running and nothing older waiting. The
 * row lock (`SKIP LOCKED`) keeps concurrent claimers apart, and the partial unique index on in-flight
 * statuses is the final guard that a service never runs two deployments.
 * Resolves `null` when nothing is runnable, `"blocked"` when the guard tripped (try again later).
 */
export async function claimNext(db: Database): Promise<Claimed | null | "blocked"> {
	const running = alias(deployment, "running");
	const older = alias(deployment, "older");
	try {
		return await db.transaction(async (tx) => {
			const [candidate] = await tx
				.select()
				.from(deployment)
				.where(
					and(
						eq(deployment.status, "queued"),
						notExists(
							tx
								.select({ one: sql`1` })
								.from(running)
								.where(
									and(
										eq(running.serviceId, deployment.serviceId),
										inArray(running.status, [...IN_FLIGHT]),
									),
								),
						),
						notExists(
							tx
								.select({ one: sql`1` })
								.from(older)
								.where(
									and(
										eq(older.serviceId, deployment.serviceId),
										eq(older.status, "queued"),
										or(
											lt(older.queuedAt, deployment.queuedAt),
											and(eq(older.queuedAt, deployment.queuedAt), lt(older.id, deployment.id)),
										),
									),
								),
						),
					),
				)
				.orderBy(asc(deployment.queuedAt), asc(deployment.id))
				.limit(1)
				.for("update", { skipLocked: true });
			if (!candidate) return null;

			const revision = found(
				(
					await tx
						.select()
						.from(serviceRevision)
						.where(eq(serviceRevision.id, candidate.revisionId))
						.limit(1)
				)[0],
				"Revision",
			);
			const policy = await getOrgPolicy(tx, candidate.organizationId);
			const reuseImage = REUSE_TRIGGERS.includes(candidate.trigger)
				? await knownImage(tx, revision)
				: null;
			const build = revision.spec.source.type !== "image" && reuseImage === null;
			const scan = policy.scanImages && reuseImage === null;
			const firstStage: DeploymentStatus = build ? "building" : scan ? "scanning" : "deploying";
			const now = new Date();
			const [claimed] = await tx
				.update(deployment)
				.set({ status: firstStage, startedAt: now, lockedAt: now })
				.where(and(eq(deployment.id, candidate.id), eq(deployment.status, "queued")))
				.returning();
			if (!claimed) return null;
			publishDeploymentEvent({
				organizationId: claimed.organizationId,
				deploymentId: claimed.id,
				serviceId: claimed.serviceId,
				status: firstStage,
				error: null,
				at: now.toISOString(),
			});
			return {
				row: claimed,
				plan: {
					build,
					scan,
					reuseImage,
					spec: revision.spec,
					revisionNumber: revision.number,
					firstStage,
				},
			};
		});
	} catch (err) {
		if (pgCode(err) === "23505") {
			log.debug({}, "another deployment of the service is still running; claim postponed");
			return "blocked";
		}
		throw err;
	}
}

/** Move a pending or running deployment to a non-terminal stage. False when it is no longer in flight. */
export async function advance(
	db: Database,
	row: Pick<DeploymentRow, "id" | "organizationId" | "serviceId">,
	status: DeploymentStatus,
	extra: Partial<Pick<DeploymentRow, "nodeId" | "image">> = {},
): Promise<boolean> {
	const updated = await db
		.update(deployment)
		.set({ status, ...extra })
		.where(and(eq(deployment.id, row.id), inArray(deployment.status, [...IN_FLIGHT])))
		.returning({ id: deployment.id });
	if (updated.length === 0) return false;
	publishDeploymentEvent({
		organizationId: row.organizationId,
		deploymentId: row.id,
		serviceId: row.serviceId,
		status,
		error: null,
		at: new Date().toISOString(),
	});
	return true;
}

/** Record the final state exactly once; later calls for an already finished deployment change nothing. */
export async function finish(
	db: Database,
	row: Pick<DeploymentRow, "id" | "organizationId" | "serviceId">,
	status: Extract<DeploymentStatus, "succeeded" | "failed" | "cancelled" | "rolled_back">,
	error: string | null,
): Promise<boolean> {
	const now = new Date();
	const updated = await db
		.update(deployment)
		.set({ status, error, finishedAt: now, lockedAt: null })
		.where(and(eq(deployment.id, row.id), inArray(deployment.status, [...PENDING_OR_RUNNING])))
		.returning({ id: deployment.id });
	if (updated.length === 0) return false;
	publishDeploymentEvent({
		organizationId: row.organizationId,
		deploymentId: row.id,
		serviceId: row.serviceId,
		status,
		error,
		at: now.toISOString(),
	});
	return true;
}

/**
 * Deployments that were running when the previous API process died. Nobody is executing them, and
 * whether the node finished the rollout is unknown, so they end `failed` with a reason (never silently
 * dropped). Queued deployments are untouched: the worker simply picks them up.
 */
export async function failInterrupted(
	db: Database,
	reason: string,
	keep: ReadonlySet<string> = new Set(),
): Promise<number> {
	const orphans = (
		await db
			.select()
			.from(deployment)
			.where(inArray(deployment.status, [...IN_FLIGHT]))
	).filter((r) => !keep.has(r.id));
	let failed = 0;
	for (const row of orphans) {
		if (!(await finish(db, row, "failed", reason))) continue;
		failed++;
		await db.insert(deploymentLog).values({
			organizationId: row.organizationId,
			deploymentId: row.id,
			stream: "system",
			line: reason,
		});
	}
	return failed;
}

/**
 * Stepped canary rollouts a previous process left undecided: in flight, with stored state in an active phase. They are
 * resumed instead of failed, because the node still holds a canary and the stored state says exactly where the rollout was.
 */
export async function findResumableCanaries(
	db: Database,
): Promise<Array<{ claimed: Claimed; state: CanaryState }>> {
	const rows = await db
		.select()
		.from(deployment)
		.where(and(inArray(deployment.status, [...IN_FLIGHT]), isNotNull(deployment.canary)));
	const out: Array<{ claimed: Claimed; state: CanaryState }> = [];
	for (const row of rows) {
		const parsed = CanaryStateSchema.safeParse(row.canary);
		if (!parsed.success || !isCanaryActive(parsed.data)) continue;
		const revision = (
			await db.select().from(serviceRevision).where(eq(serviceRevision.id, row.revisionId)).limit(1)
		)[0];
		if (!revision) continue;
		out.push({
			state: parsed.data,
			claimed: {
				row,
				plan: {
					build: false,
					scan: false,
					reuseImage: null,
					spec: revision.spec,
					revisionNumber: revision.number,
					firstStage: row.status as DeploymentStatus,
				},
			},
		});
	}
	return out;
}

export const isTerminal = (status: string): boolean =>
	(DEPLOYMENT_TERMINAL as readonly string[]).includes(status);
