import { appendAudit, type Database, service, serviceRevision } from "@wcws/db";
import { and, eq } from "drizzle-orm";
import { specHash } from "../service/service";

/** A deployment queued by `service.moveToNode` (see `MOVE_TRIGGER`). */
type MoveDeployment = {
	id: string;
	organizationId: string;
	serviceId: string;
	revisionId: string;
	triggeredBy: string | null;
};

/**
 * The placement of a service changes only when its move deployment has made the target workload healthy.
 * Until then `service.spec`, `service.nodeId` and the current revision keep describing the node that is still
 * serving, so a failed move needs no restore. Adoption is refused when the spec was edited while the
 * deployment ran: the move revision is then no longer "the current spec on another node".
 * Resolves the node the service ran on before (null when it never had one), or `false` when refused.
 */
export async function adoptMovedPlacement(
	db: Database,
	row: MoveDeployment,
): Promise<{ formerNodeId: string | null } | false> {
	return db.transaction(async (tx) => {
		const [svc] = await tx
			.select()
			.from(service)
			.where(and(eq(service.id, row.serviceId), eq(service.organizationId, row.organizationId)))
			.for("update");
		const [revision] = await tx
			.select()
			.from(serviceRevision)
			.where(
				and(
					eq(serviceRevision.id, row.revisionId),
					eq(serviceRevision.organizationId, row.organizationId),
				),
			)
			.limit(1);
		if (!svc || !revision) return false;
		const formerNodeId = svc.nodeId ?? svc.spec.nodeId;
		if (revision.spec.nodeId === svc.nodeId) return { formerNodeId: null };
		if (specHash({ ...svc.spec, nodeId: revision.spec.nodeId }) !== revision.specHash) return false;
		await tx
			.update(service)
			.set({
				spec: revision.spec,
				nodeId: revision.spec.nodeId,
				currentRevisionId: revision.id,
				updatedAt: new Date(),
			})
			.where(eq(service.id, svc.id));
		return { formerNodeId };
	});
}

/** The closing audit entry of a move (the opening one is written by the procedure that queued it). */
export async function auditMoveOutcome(
	db: Database,
	row: MoveDeployment,
	details: {
		serviceName: string;
		fromNodeId: string | null;
		toNodeId: string;
		revision: number;
		outcome: "succeeded" | "failed" | "rolled_back" | "cancelled";
		error: string | null;
	},
): Promise<void> {
	await appendAudit(db, {
		organizationId: row.organizationId,
		actorType: row.triggeredBy ? "user" : "system",
		actorId: row.triggeredBy,
		action: "service.move",
		resourceType: "service",
		resourceId: row.serviceId,
		resourceName: details.serviceName,
		metadata: {
			phase: "finished",
			fromNodeId: details.fromNodeId,
			toNodeId: details.toNodeId,
			revision: details.revision,
			deploymentId: row.id,
			success: details.outcome === "succeeded",
			outcome: details.outcome,
			...(details.error ? { error: details.error.slice(0, 500) } : {}),
		},
	});
}
