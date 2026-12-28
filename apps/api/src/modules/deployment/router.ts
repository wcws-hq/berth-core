import {
	deployment,
	deploymentLog,
	environment,
	project,
	service,
	serviceRevision,
	user,
} from "@wcws/db";
import {
	AppError,
	CanaryStateSchema,
	DEPLOYMENT_STATUSES,
	DEPLOYMENT_TERMINAL,
	type DeploymentStatus,
	isCanaryActive,
	stepDeadlineMs,
} from "@wcws/shared";
import { asc, desc, eq, gt, inArray, lt, max, sql } from "drizzle-orm";
import { z } from "zod";
import {
	decodeCursor,
	encodeCursor,
	keysetBefore,
	MAX_PAGE,
	PageInput,
	toPage,
} from "../../pagination";
import { audit, type OrgContext, orgProcedure, orgProcedureAny, router } from "../../trpc";
import { found, iso } from "../../util";
import { measureStep } from "../deploy/canary";
import { getDeployEngine } from "../deploy/engine";
import { subscribeDeploymentEvents } from "../deploy/events";
import { deploymentSelection, toDeploymentDto } from "./service";

const Id = z.string().min(1).max(64);
const TAIL_POLL_MS = 400;

const sleep = (ms: number, signal: AbortSignal | undefined) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});

const isTerminal = (status: string): boolean =>
	(DEPLOYMENT_TERMINAL as readonly string[]).includes(status);

/** Deciding a canary rollout belongs to whoever may roll back or deploy. */
const CANARY_DECISION_PERMISSIONS = [
	["deployment", "rollback"],
	["service", "deploy"],
] as const;

/**
 * Records a person's promote or abort on a running stepped canary. The decision loop acts on it at its next look,
 * so the answer says it was requested, not that it happened. Only an undecided rollout of this organization takes it.
 */
async function requestCanary(ctx: OrgContext, id: string, request: "promote" | "abort") {
	const dep = found(await ctx.repo.selectOne(deployment, eq(deployment.id, id)), "Deployment");
	const updated = await ctx.deps.db.execute(sql`
		update deployment
		set canary = canary || jsonb_build_object('request', ${request}::text, 'requestedBy', ${ctx.user.id}::text)
		where id = ${dep.id} and organization_id = ${ctx.org.orgId}
			and status in ('deploying', 'healthcheck')
			and canary->>'phase' in ('starting', 'observing')
		returning id`);
	if (updated.length === 0) {
		throw new AppError(
			"CONFLICT",
			"This deployment has no canary rollout that is waiting for a decision.",
		);
	}
	const svc = await ctx.repo.selectOne(service, eq(service.id, dep.serviceId));
	await audit.record(ctx, {
		action: request === "promote" ? "deployment.canary_promote" : "deployment.canary_abort",
		resourceType: "deployment",
		resourceId: dep.id,
		resourceName: svc?.name,
		metadata: { serviceId: dep.serviceId, decidedBy: "user", requested: true },
	});
	return { ok: true as const, requested: request };
}

const toLine = (r: typeof deploymentLog.$inferSelect) => ({
	id: r.id,
	ts: iso(r.ts),
	stream: r.stream as "stdout" | "stderr" | "system",
	line: r.line,
});

export const deploymentRouter = router({
	list: orgProcedure("deployment", "read")
		.input(
			PageInput.extend({
				serviceId: Id.optional(),
				projectId: Id.optional(),
				environmentId: Id.optional(),
				status: z
					.array(z.enum(DEPLOYMENT_STATUSES))
					.min(1)
					.max(DEPLOYMENT_STATUSES.length)
					.optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select(deploymentSelection)
				.from(deployment)
				.innerJoin(service, eq(service.id, deployment.serviceId))
				.innerJoin(environment, eq(environment.id, service.environmentId))
				.innerJoin(project, eq(project.id, environment.projectId))
				.innerJoin(serviceRevision, eq(serviceRevision.id, deployment.revisionId))
				.leftJoin(user, eq(user.id, deployment.triggeredBy))
				.where(
					ctx.repo.where(
						deployment,
						input.serviceId ? eq(deployment.serviceId, input.serviceId) : undefined,
						input.projectId ? eq(project.id, input.projectId) : undefined,
						input.environmentId ? eq(environment.id, input.environmentId) : undefined,
						input.status ? inArray(deployment.status, input.status) : undefined,
						keysetBefore(deployment.createdAt, deployment.id, input.cursor),
					),
				)
				.orderBy(desc(deployment.createdAt), desc(deployment.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.d.createdAt, r.d.id));
			return { items: page.items.map(toDeploymentDto), nextCursor: page.nextCursor };
		}),

	get: orgProcedure("deployment", "read")
		.input(z.object({ id: Id }))
		.query(async ({ ctx, input }) => {
			const row = (
				await ctx.deps.db
					.select(deploymentSelection)
					.from(deployment)
					.innerJoin(service, eq(service.id, deployment.serviceId))
					.innerJoin(environment, eq(environment.id, service.environmentId))
					.innerJoin(project, eq(project.id, environment.projectId))
					.innerJoin(serviceRevision, eq(serviceRevision.id, deployment.revisionId))
					.leftJoin(user, eq(user.id, deployment.triggeredBy))
					.where(ctx.repo.where(deployment, eq(deployment.id, input.id)))
					.limit(1)
			)[0];
			return toDeploymentDto(found(row, "Deployment"));
		}),

	/** Stored log lines, oldest first. Page forward with `nextCursor`; follow a running deployment with `tail`. */
	logs: orgProcedure("deployment", "read")
		.input(PageInput.extend({ deploymentId: Id }))
		.query(async ({ ctx, input }) => {
			const dep = found(
				await ctx.repo.selectOne(deployment, eq(deployment.id, input.deploymentId)),
				"Deployment",
			);
			const after = input.cursor ? Number(decodeCursor(input.cursor).id) : 0;
			const rows = await ctx.repo.query(deploymentLog, {
				where: [
					eq(deploymentLog.deploymentId, dep.id),
					Number.isSafeInteger(after) ? gt(deploymentLog.id, after) : undefined,
				],
				orderBy: [asc(deploymentLog.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(iso(r.ts), r.id));
			return {
				items: page.items.map(toLine),
				nextCursor: page.nextCursor,
				status: dep.status as DeploymentStatus,
			};
		}),

	/**
	 * SSE: log lines after `afterId` (0 for all), in batches, then new ones as they are written. Ends
	 * with `done: true` once the deployment is finished and every line has been sent.
	 */
	tail: orgProcedure("deployment", "read")
		.input(z.object({ deploymentId: Id, afterId: z.number().int().min(0).default(0) }))
		.subscription(async function* ({ ctx, input, signal }) {
			found(
				await ctx.repo.selectOne(deployment, eq(deployment.id, input.deploymentId)),
				"Deployment",
			);
			let after = input.afterId;
			while (!signal?.aborted) {
				// Status first: lines are flushed before a deployment is marked finished, so a finished
				// status followed by an empty read means nothing is left.
				const dep = await ctx.repo.selectOne(deployment, eq(deployment.id, input.deploymentId));
				if (!dep) return;
				const rows = await ctx.repo.query(deploymentLog, {
					where: [eq(deploymentLog.deploymentId, dep.id), gt(deploymentLog.id, after)],
					orderBy: [asc(deploymentLog.id)],
					limit: MAX_PAGE,
				});
				const last = rows[rows.length - 1];
				if (last) {
					after = last.id;
					yield { lines: rows.map(toLine), status: dep.status as DeploymentStatus, done: false };
					continue;
				}
				if (isTerminal(dep.status)) {
					yield { lines: [], status: dep.status as DeploymentStatus, done: true };
					return;
				}
				await sleep(TAIL_POLL_MS, signal);
			}
		}),

	/** SSE: every status transition of deployments of one service, or of the whole organization. */
	events: orgProcedure("deployment", "read")
		.input(z.object({ serviceId: Id.optional() }))
		.subscription(async function* ({ ctx, input, signal }) {
			if (input.serviceId) {
				found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
			}
			const orgId = ctx.org.orgId;
			for await (const event of subscribeDeploymentEvents(
				(e) => e.organizationId === orgId && (!input.serviceId || e.serviceId === input.serviceId),
				signal,
			)) {
				yield {
					deploymentId: event.deploymentId,
					serviceId: event.serviceId,
					status: event.status,
					error: event.error,
					at: event.at,
				};
			}
		}),

	/**
	 * The stepped canary of a deployment: where the rollout stands, its evaluation table, and while it runs the live
	 * numbers of the current step (canary against stable over the same window) with the seconds left in the step.
	 * Null for a deployment that is not a stepped canary.
	 */
	canary: orgProcedure("deployment", "read")
		.input(z.object({ id: Id }))
		.query(async ({ ctx, input }) => {
			const dep = found(
				await ctx.repo.selectOne(deployment, eq(deployment.id, input.id)),
				"Deployment",
			);
			const parsed = CanaryStateSchema.safeParse(dep.canary);
			if (!parsed.success) return null;
			const state = parsed.data;
			const options = getDeployEngine().canary;
			const now = options.clock.now();
			const live =
				isCanaryActive(state) && state.stepStartedAt !== null
					? await measureStep(options, dep, state, now).catch(() => null)
					: null;
			const deadline =
				state.stepStartedAt === null
					? null
					: stepDeadlineMs(Date.parse(state.stepStartedAt), state.slo.observeSec, state.extensions);
			return {
				state,
				active: isCanaryActive(state),
				live: live
					? {
							canary: live.evaluation.canary,
							stable: live.evaluation.stable,
							verdict: live.evaluation.verdict,
							reasons: live.evaluation.reasons,
						}
					: null,
				secondsLeft: deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000)),
			};
		}),

	/** Promote the canary now, skipping the steps that are left. The decision loop carries it out at its next look. */
	promoteCanary: orgProcedureAny(CANARY_DECISION_PERMISSIONS)
		.input(z.object({ id: Id }))
		.mutation(async ({ ctx, input }) => requestCanary(ctx, input.id, "promote")),

	/** Roll the canary back now. The decision loop carries it out at its next look. */
	abortCanary: orgProcedureAny(CANARY_DECISION_PERMISSIONS)
		.input(z.object({ id: Id }))
		.mutation(async ({ ctx, input }) => requestCanary(ctx, input.id, "abort")),

	cancel: orgProcedure("deployment", "cancel")
		.input(z.object({ id: Id }))
		.mutation(async ({ ctx, input }) => {
			const dep = found(
				await ctx.repo.selectOne(deployment, eq(deployment.id, input.id)),
				"Deployment",
			);
			const svc = await ctx.repo.selectOne(service, eq(service.id, dep.serviceId));
			await getDeployEngine().cancel(dep.id);
			await audit.record(ctx, {
				action: "deployment.cancel",
				resourceType: "deployment",
				resourceId: dep.id,
				resourceName: svc?.name,
				metadata: { serviceId: dep.serviceId, statusWas: dep.status },
			});
			return { ok: true as const };
		}),

	/** Revisions of a service that deployed successfully before, newest first: what a rollback can go back to. */
	rollbackTargets: orgProcedure("deployment", "rollback")
		.input(PageInput.extend({ serviceId: Id }))
		.query(async ({ ctx, input }) => {
			found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
			const before = input.cursor ? Number(decodeCursor(input.cursor).sort) : null;
			const rows = await ctx.deps.db
				.select({
					revisionId: serviceRevision.id,
					number: serviceRevision.number,
					note: serviceRevision.note,
					deployedAt: max(deployment.finishedAt),
					deployments: sql<number>`count(*)::int`,
				})
				.from(deployment)
				.innerJoin(serviceRevision, eq(serviceRevision.id, deployment.revisionId))
				.where(
					ctx.repo.where(
						deployment,
						eq(deployment.serviceId, input.serviceId),
						eq(deployment.status, "succeeded"),
						before !== null && Number.isSafeInteger(before)
							? lt(serviceRevision.number, before)
							: undefined,
					),
				)
				.groupBy(serviceRevision.id, serviceRevision.number, serviceRevision.note)
				.orderBy(desc(serviceRevision.number))
				.limit(input.limit + 1);
			const active = (
				await ctx.repo.query(deployment, {
					where: [eq(deployment.serviceId, input.serviceId), eq(deployment.status, "succeeded")],
					orderBy: [desc(deployment.finishedAt), desc(deployment.id)],
					limit: 1,
				})
			)[0];
			const page = toPage(rows, input.limit, (r) => encodeCursor(String(r.number), r.revisionId));
			return {
				items: page.items.map((r) => ({
					revisionId: r.revisionId,
					revision: r.number,
					note: r.note,
					deployedAt: r.deployedAt ? iso(r.deployedAt) : null,
					successfulDeployments: r.deployments,
					active: r.revisionId === active?.revisionId,
				})),
				nextCursor: page.nextCursor,
			};
		}),
});
