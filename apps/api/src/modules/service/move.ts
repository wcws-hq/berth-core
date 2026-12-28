import { deployment, node, service, serviceRevision } from "@wcws/db";
import { AppError, hasErrors, newId, type ServiceSpec } from "@wcws/shared";
import { and, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { getDeployEngine } from "../deploy/engine";
import { MOVE_TRIGGER, PENDING_OR_RUNNING } from "../deploy/state";
import { assertNoErrors, evaluateSpec, specHash } from "./service";

/** Same budget as `service.deploy`: a move queues a deployment. */
const moveRate = { name: "service.move", max: 120, windowSec: 60 };

const MoveInput = z.object({
	id: z.string().min(1).max(64),
	targetNodeId: z.string().min(1).max(64),
});

/**
 * What the caller must know before and after a move. Volume data is never migrated; routing is per node, so
 * domains must be pointed at the target by whoever controls DNS.
 */
export function moveWarnings(
	spec: ServiceSpec,
	from: { name: string } | undefined,
	to: { name: string; capabilities: readonly string[] },
): string[] {
	const warnings: string[] = [];
	const origin = from ? `node ${from.name}` : "the previous node";
	if (spec.database) {
		warnings.push(
			`Database data is NOT migrated. The database starts empty on ${to.name}; its volumes stay on ${origin} (they are not deleted). Restore a backup on the new node if you need the data.`,
		);
	} else if (spec.volumes.length > 0) {
		warnings.push(
			`Volume data is NOT migrated. The ${spec.volumes.length} volume(s) of this service start empty on ${to.name}; the existing data stays on ${origin} (it is not deleted).`,
		);
	}
	if (spec.domains.length > 0) {
		warnings.push(
			"Routing is per node: the old node keeps serving until the new workload is healthy and then stops. Point the DNS of the service's domains at the new node.",
		);
		if (!to.capabilities.includes("ingress")) {
			warnings.push(
				`Node ${to.name} does not advertise the ingress capability; the domains may not be routed there.`,
			);
		}
	}
	return warnings;
}

export const serviceMoveRouter = router({
	/**
	 * Move a service to another node. Queues a deployment of the current spec on the target; the service keeps
	 * its placement (and the old workload keeps serving) until the new workload is healthy, only then the old one
	 * is removed from its node (volumes are kept) and the placement switches. A failed deployment changes nothing
	 * but is recorded.
	 */
	moveToNode: orgProcedure("service", "update")
		.meta({ rateLimit: moveRate })
		.input(MoveInput)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.perms.has("service:deploy")) {
				throw new AppError("FORBIDDEN", "You do not have permission to do this");
			}
			const engine = getDeployEngine();
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			if (svc.previewOfId) {
				throw new AppError(
					"BAD_REQUEST",
					"A preview follows its parent service; move the parent instead.",
				);
			}
			if (svc.desiredState === "stopped") {
				throw new AppError("CONFLICT", "The service is stopped. Start it before you move it.");
			}
			const fromNodeId = svc.nodeId ?? svc.spec.nodeId;
			if (input.targetNodeId === fromNodeId) {
				throw new AppError("BAD_REQUEST", "The service already runs on that node.");
			}
			const target = found(await ctx.repo.selectOne(node, eq(node.id, input.targetNodeId)), "Node");
			if (target.status === "revoked") {
				throw new AppError("BAD_REQUEST", `Node ${target.name} is revoked.`);
			}
			if (!target.capabilities.includes("deploy")) {
				throw new AppError(
					"BAD_REQUEST",
					`Node ${target.name} cannot run workloads (no deploy capability).`,
				);
			}
			if (!engine.isNodeOnline(target.id)) {
				throw new AppError(
					"CONFLICT",
					`Node ${target.name} is offline. Start its agent and try again.`,
				);
			}
			const [busy] = await ctx.deps.db
				.select({ id: deployment.id })
				.from(deployment)
				.where(
					and(
						eq(deployment.organizationId, ctx.org.orgId),
						eq(deployment.serviceId, svc.id),
						inArray(deployment.status, [...PENDING_OR_RUNNING]),
					),
				)
				.limit(1);
			if (busy) {
				throw new AppError(
					"CONFLICT",
					"A deployment is in progress; wait for it before you move the service.",
				);
			}

			const spec: ServiceSpec = { ...svc.spec, nodeId: target.id };
			const { violations } = await evaluateSpec(
				ctx,
				ctx.repo,
				ctx.deps.db,
				svc.environmentId,
				spec,
				{
					excludeServiceId: svc.id,
				},
			);
			if (hasErrors(violations)) {
				await audit.record(ctx, {
					action: "policy.violation",
					resourceType: "service",
					resourceId: svc.id,
					resourceName: svc.name,
					metadata: {
						attempted: "service.move",
						codes: violations.filter((v) => v.severity === "error").map((v) => v.code),
					},
				});
				assertNoErrors(violations);
			}

			// The move revision is a new immutable revision; the service row keeps pointing at the current one
			// until the deployment of it succeeds (see deploy/placement.ts).
			const revision = await ctx.withTx(async (tx, repo) => {
				const [locked] = await tx
					.select()
					.from(service)
					.where(repo.where(service, eq(service.id, svc.id)))
					.for("update");
				const row = found(locked, "Service");
				if (specHash({ ...row.spec, nodeId: target.id }) !== specHash(spec)) {
					throw new AppError(
						"CONFLICT",
						"The service changed while the move was being prepared. Try again.",
					);
				}
				const last = (
					await tx
						.select({ n: max(serviceRevision.number) })
						.from(serviceRevision)
						.where(eq(serviceRevision.serviceId, row.id))
				)[0]?.n;
				const number = (last ?? 0) + 1;
				const id = newId("rev");
				await repo.insert(serviceRevision, {
					id,
					serviceId: row.id,
					number,
					spec,
					specHash: specHash(spec),
					note: `Move to node ${target.name}`,
					createdBy: ctx.user.id,
				});
				return { id, number };
			});

			const queued = await engine.queue(
				{
					serviceId: svc.id,
					revisionId: revision.id,
					trigger: { kind: MOVE_TRIGGER, userId: ctx.user.id, commit: null },
				},
				(tx, q) =>
					audit
						.record(
							ctx,
							{
								action: "service.move",
								resourceType: "service",
								resourceId: svc.id,
								resourceName: svc.name,
								metadata: {
									phase: "queued",
									fromNodeId,
									toNodeId: target.id,
									revision: q.revisionNumber,
									deploymentId: q.deploymentId,
								},
							},
							tx,
						)
						.then(() => undefined),
			);
			const from = await ctx.repo.selectOne(node, eq(node.id, fromNodeId));
			return {
				deploymentId: queued.deploymentId,
				revisionId: revision.id,
				revision: revision.number,
				fromNodeId,
				toNodeId: target.id,
				status: "queued" as const,
				warnings: moveWarnings(spec, from, target),
			};
		}),
});
