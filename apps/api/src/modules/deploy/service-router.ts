import { service } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { getDeployEngine } from "./engine";
import { deployHookState, deployHookUrl, removeDeployHook, setDeployHook } from "./hook";

const Id = z.object({ id: z.string().min(1).max(64) });

/** Deploys are cheap to request and expensive to run: keep one caller from flooding the queue. */
const deployRate = { name: "service.deploy", max: 120, windowSec: 60 };
/** Creating or replacing a hook token is rare; a script calling it in a loop is a mistake. */
const hookRate = { name: "service.deployHook", max: 20, windowSec: 60 };

/**
 * The deploy and lifecycle procedures of `service`, merged into the service router by the service
 * module. Each one proves the service belongs to the caller's organization before the engine (which
 * is addressed by id only) is touched.
 */
export const serviceDeployRouter = router({
	/** Snapshot the current spec into a revision and queue a deployment of it. */
	deploy: orgProcedure("service", "deploy")
		.meta({ rateLimit: deployRate })
		.input(Id.extend({ note: z.string().max(280).optional(), noCache: z.boolean().optional() }))
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			if (input.noCache && svc.spec.source.type === "image") {
				throw new AppError(
					"BAD_REQUEST",
					"A rebuild needs a git or upload source. An image service has nothing to build.",
				);
			}
			const queued = await getDeployEngine().queue(
				{
					serviceId: svc.id,
					trigger: { kind: "manual", userId: ctx.user.id, commit: null },
					...(input.note ? { note: input.note } : {}),
					...(input.noCache ? { noCache: true } : {}),
				},
				(tx, q) =>
					audit
						.record(
							ctx,
							{
								action: "service.deploy",
								resourceType: "service",
								resourceId: svc.id,
								resourceName: svc.name,
								metadata: {
									trigger: "manual",
									...(input.noCache ? { noCache: true } : {}),
									deploymentId: q.deploymentId,
									revision: q.revisionNumber,
								},
							},
							tx,
						)
						.then(() => undefined),
			);
			return {
				deploymentId: queued.deploymentId,
				revisionId: queued.revisionId,
				revision: queued.revisionNumber,
				status: "queued" as const,
				deduped: queued.deduped,
			};
		}),

	/**
	 * Roll back to an earlier revision: a new revision copies that revision's spec, becomes the saved spec of the
	 * service and is deployed with the image the old revision last ran with.
	 */
	rollback: orgProcedure("deployment", "rollback")
		.meta({ rateLimit: deployRate })
		.input(Id.extend({ revisionId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const result = await getDeployEngine().rollback(
				{
					serviceId: svc.id,
					toRevisionId: input.revisionId,
					trigger: { type: "rollback", userId: ctx.user.id },
				},
				(tx, q) =>
					audit
						.record(
							ctx,
							{
								action: "service.rollback",
								resourceType: "service",
								resourceId: svc.id,
								resourceName: svc.name,
								metadata: {
									deploymentId: q.deploymentId,
									revision: q.revisionNumber,
									toRevision: q.restoredFrom ?? q.revisionNumber,
								},
							},
							tx,
						)
						.then(() => undefined),
			);
			return {
				deploymentId: result.deploymentId,
				revisionId: result.revisionId,
				revision: result.revision,
				status: "queued" as const,
			};
		}),

	restart: orgProcedure("service", "deploy")
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			await getDeployEngine().restart(svc.id);
			await audit.record(ctx, {
				action: "service.restart",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
			});
			return { ok: true as const };
		}),

	stop: orgProcedure("service", "deploy")
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			await getDeployEngine().stop(svc.id);
			await audit.record(ctx, {
				action: "service.stop",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
			});
			return { ok: true as const };
		}),

	/** Run a stopped service again: redeploys the revision that last ran. */
	start: orgProcedure("service", "deploy")
		.meta({ rateLimit: deployRate })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const { deploymentId } = await getDeployEngine().start(svc.id, (tx, q) =>
				audit
					.record(
						ctx,
						{
							action: "service.deploy",
							resourceType: "service",
							resourceId: svc.id,
							resourceName: svc.name,
							metadata: {
								trigger: "start",
								deploymentId: q.deploymentId,
								revision: q.revisionNumber,
							},
						},
						tx,
					)
					.then(() => undefined),
			);
			return { deploymentId, status: "queued" as const };
		}),

	/**
	 * Whether the service has a deploy hook and since when. The token is not stored, so it cannot be returned here:
	 * `regenerateDeployHook` shows the URL once, when it is made.
	 */
	deployHookInfo: orgProcedure("service", "update")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const state = await deployHookState(ctx.deps.db, ctx.org.orgId, svc.id);
			return state.exists
				? { exists: true as const, createdAt: state.createdAt.toISOString() }
				: { exists: false as const, createdAt: null };
		}),

	/** Create the deploy hook, or replace its token (the old URL stops working). The URL is returned this once. */
	regenerateDeployHook: orgProcedure("service", "update")
		.meta({ rateLimit: hookRate })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const made = await ctx.deps.db.transaction(async (tx) => {
				const hook = await setDeployHook(tx, {
					organizationId: ctx.org.orgId,
					serviceId: svc.id,
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "service.deploy_hook_regenerate",
						resourceType: "service",
						resourceId: svc.id,
						resourceName: svc.name,
					},
					tx,
				);
				return hook;
			});
			return {
				url: deployHookUrl(ctx.deps.config.baseUrl, svc.id, made.token),
				createdAt: made.createdAt.toISOString(),
			};
		}),

	removeDeployHook: orgProcedure("service", "update")
		.meta({ rateLimit: hookRate })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const removed = await ctx.deps.db.transaction(async (tx) => {
				const had = await removeDeployHook(tx, ctx.org.orgId, svc.id);
				if (had) {
					await audit.record(
						ctx,
						{
							action: "service.deploy_hook_remove",
							resourceType: "service",
							resourceId: svc.id,
							resourceName: svc.name,
						},
						tx,
					);
				}
				return had;
			});
			return { removed };
		}),

	/** Live state: desired state, active revision, the latest deployment and what the node reports now. */
	status: orgProcedure("service", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			return getDeployEngine().status(svc.id);
		}),

	/**
	 * Take the workload off its node and delete the service. `force` removes the service even when its
	 * node is offline (the workload is then left on that node).
	 */
	remove: orgProcedure("service", "delete")
		.input(
			Id.extend({ purgeVolumes: z.boolean().default(false), force: z.boolean().default(false) }),
		)
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			await getDeployEngine().teardown(svc.id, {
				purgeVolumes: input.purgeVolumes,
				force: input.force,
			});
			return ctx.withTx(async (tx, repo) => {
				await repo.remove(service, eq(service.id, svc.id));
				await audit.record(
					ctx,
					{
						action: "service.delete",
						resourceType: "service",
						resourceId: svc.id,
						resourceName: svc.name,
						metadata: { teardown: true, purgeVolumes: input.purgeVolumes, forced: input.force },
					},
					tx,
				);
				return { ok: true as const };
			});
		}),
});
