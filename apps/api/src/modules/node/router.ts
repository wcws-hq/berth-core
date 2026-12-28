import { node } from "@wcws/db";
import { AppError, nodeInUseMessage, RuntimeKindSchema } from "@wcws/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { tryGetGatewayHub } from "../gateway/hub";
import {
	CleanupScheduleInput,
	deleteCleanupSchedule,
	getCleanupSchedule,
	listCleanupRuns,
	NodeId,
	nodeResources,
	PruneInput,
	pruneNode,
	upsertCleanupSchedule,
} from "./cleanup";
import { localNodeId, mintEnrollToken, prepareNode, serviceCounts, toNodeDto } from "./service";

const Id = z.object({ id: z.string().min(1).max(64) });
const NodeName = z.string().trim().min(1).max(64);

const requireHub = () => {
	const hub = tryGetGatewayHub();
	if (!hub) throw new AppError("AGENT_OFFLINE", "The agent gateway is not running.");
	return hub;
};

export const nodeRouter = router({
	list: orgProcedure("node", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select()
				.from(node)
				.where(ctx.repo.where(node, keysetBefore(node.createdAt, node.id, input.cursor)))
				.orderBy(desc(node.createdAt), desc(node.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			const counts = await serviceCounts(
				ctx.deps.db,
				ctx.repo,
				page.items.map((r) => r.id),
			);
			const hub = tryGetGatewayHub();
			const local = await localNodeId(ctx.deps.db, ctx.org.orgId);
			return {
				items: page.items.map((r) =>
					toNodeDto(r, hub?.isOnline(r.id) ?? false, counts.get(r.id) ?? 0, r.id === local),
				),
				nextCursor: page.nextCursor,
			};
		}),

	get: orgProcedure("node", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
			const counts = await serviceCounts(ctx.deps.db, ctx.repo, [row.id]);
			return toNodeDto(
				row,
				tryGetGatewayHub()?.isOnline(row.id) ?? false,
				counts.get(row.id) ?? 0,
				row.id === (await localNodeId(ctx.deps.db, ctx.org.orgId)),
			);
		}),

	/** The returned join token is the only copy of its secret; only a hash is stored. */
	createEnrollToken: orgProcedure("node", "create")
		.meta({ rateLimit: { name: "node.enroll_token", max: 20, windowSec: 60 } })
		.input(z.object({ name: NodeName, runtime: RuntimeKindSchema }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx) => {
				const minted = await mintEnrollToken(
					ctx.deps,
					{
						organizationId: ctx.org.orgId,
						name: input.name,
						runtime: input.runtime,
						createdBy: ctx.user.id,
					},
					tx,
				);
				await audit.record(
					ctx,
					{
						action: "node.enroll_token",
						resourceType: "enroll_token",
						resourceId: minted.id,
						resourceName: input.name,
						metadata: { runtime: input.runtime },
					},
					tx,
				);
				return { id: minted.id, token: minted.token, expiresAt: iso(minted.expiresAt) };
			}),
		),

	rename: orgProcedure("node", "update")
		.input(Id.extend({ name: NodeName }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const [row] = await repo.update(
					node,
					{ name: input.name, updatedAt: new Date() },
					eq(node.id, input.id),
				);
				const updated = found(row, "Node");
				await audit.record(
					ctx,
					{
						action: "node.update",
						resourceType: "node",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { rename: true },
					},
					tx,
				);
				const placed = (await serviceCounts(tx, repo, [updated.id])).get(updated.id) ?? 0;
				return toNodeDto(
					updated,
					tryGetGatewayHub()?.isOnline(updated.id) ?? false,
					placed,
					updated.id === (await localNodeId(tx, ctx.org.orgId)),
				);
			}),
		),

	/** Cuts the live connection and refuses the node's certificate from now on. */
	revoke: orgProcedure("node", "delete")
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const result = await ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(node, eq(node.id, input.id)), "Node");
				if (existing.revokedAt) return { row: existing, changed: false };
				const [row] = await repo.update(
					node,
					{ revokedAt: new Date(), status: "revoked", updatedAt: new Date() },
					and(eq(node.id, input.id), isNull(node.revokedAt)),
				);
				const revoked = found(row, "Node");
				await audit.record(
					ctx,
					{
						action: "node.revoke",
						resourceType: "node",
						resourceId: revoked.id,
						resourceName: revoked.name,
					},
					tx,
				);
				return { row: revoked, changed: true };
			});
			tryGetGatewayHub()?.disconnect(input.id, "node revoked");
			const counts = await serviceCounts(ctx.deps.db, ctx.repo, [input.id]);
			return toNodeDto(
				result.row,
				false,
				counts.get(input.id) ?? 0,
				result.row.id === (await localNodeId(ctx.deps.db, ctx.org.orgId)),
			);
		}),

	delete: orgProcedure("node", "delete")
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			await ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(node, eq(node.id, input.id)), "Node");
				const placed = (await serviceCounts(tx, repo, [existing.id])).get(existing.id) ?? 0;
				if (placed > 0) {
					throw new AppError("CONFLICT", nodeInUseMessage(placed));
				}
				await repo.remove(node, eq(node.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "node.delete",
						resourceType: "node",
						resourceId: existing.id,
						resourceName: existing.name,
					},
					tx,
				);
			});
			tryGetGatewayHub()?.disconnect(input.id, "node deleted");
			return { id: input.id };
		}),

	/** Sets up the edge proxy / ingress. Also runs automatically after a node's first connection. */
	prepare: orgProcedure("node", "update")
		.meta({ rateLimit: { name: "node.prepare", max: 10, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
			const hub = requireHub();
			// Audited as an attempt: the outcome is recorded on the node row either way.
			await audit.record(ctx, {
				action: "node.prepare",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
			});
			return prepareNode(ctx.deps, hub, row);
		}),

	/** Live facts from the agent (engine version, resources). */
	inspect: orgProcedure("node", "read")
		.meta({ rateLimit: { name: "node.inspect", max: 30, windowSec: 60 } })
		.input(Id)
		.query(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
			const data = await requireHub().call(row.id, { kind: "node.inspect" }, { timeoutMs: 30_000 });
			return { info: z.record(z.string(), z.unknown()).catch({}).parse(data) };
		}),

	/** Containers, images, volumes, networks and disk usage of the node (a namespace summary on Kubernetes). */
	resources: orgProcedure("node", "read")
		.meta({ rateLimit: { name: "node.resources", max: 20, windowSec: 60 } })
		.input(NodeId)
		.query(({ ctx, input }) => nodeResources(ctx, input.id)),

	/**
	 * Remove unused, Berth-labelled resources. `dryRun` lists what would go; a real run is audited, recorded in
	 * the cleanup history and finishes in the background.
	 */
	prune: orgProcedure("node", "update")
		.meta({ rateLimit: { name: "node.prune", max: 20, windowSec: 60 } })
		.input(PruneInput)
		.mutation(({ ctx, input }) => pruneNode(ctx, input)),

	cleanupSchedule: orgProcedure("node", "read")
		.input(NodeId)
		.query(({ ctx, input }) => getCleanupSchedule(ctx, input.id)),

	setCleanupSchedule: orgProcedure("node", "update")
		.meta({ rateLimit: { name: "node.cleanup_schedule", max: 20, windowSec: 60 } })
		.input(CleanupScheduleInput)
		.mutation(({ ctx, input }) => upsertCleanupSchedule(ctx, input)),

	deleteCleanupSchedule: orgProcedure("node", "update")
		.input(NodeId)
		.mutation(({ ctx, input }) => deleteCleanupSchedule(ctx, input.id)),

	cleanupRuns: orgProcedure("node", "read")
		.input(PageInput.extend({ id: z.string().min(1).max(64) }))
		.query(({ ctx, input }) => listCleanupRuns(ctx, input)),
});
