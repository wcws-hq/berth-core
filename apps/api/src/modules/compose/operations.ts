import { composeStack, deployment, environment, node, project, secret, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, newId } from "@wcws/shared";
import { type ComposeImportResult, maskDotenv } from "@wcws/templates";
import { and, desc, eq, inArray } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { found, slugFromName } from "../../util";
import { applyServiceSpec, assertNoErrors, evaluateSpec } from "../service/service";
import { getDeployEngine } from "../template/engine-port";
import { provisionService, recordPolicyViolation } from "../template/provision";
import {
	DEFAULT_ROLLOUT_TUNING,
	type PlannedService,
	type QueuedDeployment,
	type RolloutTuning,
	startRollout,
} from "../template/rollout";
import { trackRollout } from "../template/service";
import {
	type ComposeSourceInput,
	type ComposeSourceUpdate,
	readSource,
	updatedSource,
} from "./source";
import {
	applySecrets,
	assertPlanOk,
	decryptEnv,
	diffStack,
	encryptEnv,
	loadStack,
	mergeEnvText,
	nameConflicts,
	planStack,
	referencedInEnvironment,
	requirePermission,
	type SecretChanges,
	type StackChange,
	secretChanges,
	stackContext,
	stackServices,
} from "./stack";

const log = getLogger("compose");

/* ------------------------------------------------------------ DTO helpers */

/** What a plan looks like to a client: specs and names, never secret values. */
function planDto(plan: ComposeImportResult) {
	return {
		ok: plan.ok,
		issues: plan.issues,
		notes: plan.notes,
		envRefs: plan.envRefs,
		services: plan.services.map((s) => ({
			name: s.name,
			composeName: s.composeName,
			built: s.built,
			dependsOn: s.dependsOn,
			spec: s.spec,
		})),
		dependencyOrder: plan.services.map((s) => s.name),
		secretNames: plan.secrets.map((s) => s.name),
	};
}

const changeDto = (c: StackChange) => ({
	name: c.name,
	kind: c.kind,
	...(c.kind === "update" ? { changedKeys: c.changedKeys } : {}),
});

function slugForStack(name: string): string {
	return slugFromName(name) || "stack";
}

/* --------------------------------------------------------------- preview */

export type PreviewInput = {
	environmentId: string;
	name: string;
	nodeId: string;
	source: ComposeSourceInput;
	envText: string;
	namePrefix?: string | null | undefined;
};

/** Dry run of `compose.create`: reads the source, converts it, reports names that are already taken. Writes nothing. */
export async function previewStack(ctx: OrgContext, input: PreviewInput) {
	const env = found(
		await ctx.repo.selectOne(environment, eq(environment.id, input.environmentId)),
		"Environment",
	);
	const proj = found(await ctx.repo.selectOne(project, eq(project.id, env.projectId)), "Project");
	found(await ctx.repo.selectOne(node, eq(node.id, input.nodeId)), "Node");
	const slug = slugForStack(input.name);
	const namePrefix = input.namePrefix === undefined ? slug : input.namePrefix;
	const source = await readSource(ctx, input.source);
	const plan = planStack(
		{ projectSlug: proj.slug, slug, nodeId: input.nodeId, namePrefix },
		source,
		input.envText,
	);
	const taken = await ctx.repo.selectOne(
		composeStack,
		eq(composeStack.environmentId, env.id),
		eq(composeStack.slug, slug),
	);
	return {
		slug,
		namePrefix,
		slugTaken: taken !== undefined,
		nameConflicts: await nameConflicts(
			ctx.deps.db,
			ctx.repo,
			env.id,
			plan.services.map((s) => s.name),
			null,
		),
		sourceKind: source.kind,
		yaml: source.yaml,
		...planDto(plan),
	};
}

/* ---------------------------------------------------------------- create */

export type CreateInput = PreviewInput & { deploy: boolean };

export async function createStack(
	ctx: OrgContext,
	input: CreateInput,
	tuning: RolloutTuning = DEFAULT_ROLLOUT_TUNING,
) {
	const env = found(
		await ctx.repo.selectOne(environment, eq(environment.id, input.environmentId)),
		"Environment",
	);
	const proj = found(await ctx.repo.selectOne(project, eq(project.id, env.projectId)), "Project");
	found(await ctx.repo.selectOne(node, eq(node.id, input.nodeId)), "Node");
	const slug = slugForStack(input.name);
	const namePrefix = input.namePrefix === undefined ? slug : input.namePrefix;
	if (
		await ctx.repo.selectOne(
			composeStack,
			eq(composeStack.environmentId, env.id),
			eq(composeStack.slug, slug),
		)
	) {
		throw new AppError("CONFLICT", `A stack named "${slug}" already exists in this environment.`);
	}
	const source = await readSource(ctx, input.source);
	const plan = planStack(
		{ projectSlug: proj.slug, slug, nodeId: input.nodeId, namePrefix },
		source,
		input.envText,
	);
	assertPlanOk(plan);
	const taken = await nameConflicts(
		ctx.deps.db,
		ctx.repo,
		env.id,
		plan.services.map((s) => s.name),
		null,
	);
	if (taken.length > 0) {
		throw new AppError(
			"CONFLICT",
			`These services already exist in the environment: ${taken.join(", ")}. Use another stack name or name prefix.`,
		);
	}

	const stackId = newId("stk");
	let created: Array<{ id: string; name: string }>;
	try {
		created = await ctx.withTx(async (tx, repo) => {
			await repo.insert(composeStack, {
				id: stackId,
				environmentId: env.id,
				name: input.name,
				slug,
				sourceKind: source.kind,
				git: source.git,
				yaml: source.yaml,
				envText: encryptEnv(ctx, stackId, input.envText),
				nodeId: input.nodeId,
				namePrefix,
				managedSecrets: [],
				createdBy: ctx.user.id,
			});
			const changes = await secretChanges(ctx, repo, env.id, { managedSecrets: [] }, plan.secrets);
			const managed = await applySecrets(ctx, repo, env.id, plan.secrets, changes);
			await repo.update(composeStack, { managedSecrets: managed }, eq(composeStack.id, stackId));
			const out: Array<{ id: string; name: string }> = [];
			for (const planned of plan.services) {
				const p = await provisionService(ctx, tx, repo, {
					environmentId: env.id,
					name: planned.name,
					spec: planned.spec,
					note: `Created from compose stack ${input.name}`,
				});
				await repo.update(service, { stackId }, eq(service.id, p.id));
				out.push({ id: p.id, name: p.name });
			}
			await audit.record(
				ctx,
				{
					action: "compose.create",
					resourceType: "composeStack",
					resourceId: stackId,
					resourceName: input.name,
					metadata: {
						environmentId: env.id,
						sourceKind: source.kind,
						services: out.map((s) => s.name),
						secretCount: changes.create.length,
						nodeId: input.nodeId,
					},
				},
				tx,
			);
			return out;
		});
	} catch (e) {
		await recordPolicyViolation(ctx, "compose.create", input.name, e);
		throw e;
	}

	const ids = new Map(created.map((c) => [c.name, c.id]));
	const planned: PlannedService[] = plan.services.map((s) => ({
		id: ids.get(s.name) ?? "",
		name: s.name,
		dependsOn: s.dependsOn,
	}));
	let deployments: QueuedDeployment[] = [];
	if (input.deploy) deployments = await rollOut(ctx, stackId, "compose.create", planned, tuning);
	return {
		id: stackId,
		slug,
		services: planned,
		secretNames: plan.secrets.map((s) => s.name),
		notes: plan.notes,
		warnings: plan.issues.filter((i) => i.severity === "warning"),
		deployments,
	};
}

async function rollOut(
	ctx: OrgContext,
	stackId: string,
	action: "compose.create" | "compose.redeploy",
	planned: readonly PlannedService[],
	tuning: RolloutTuning,
): Promise<QueuedDeployment[]> {
	const rollout = await startRollout(
		ctx.deps.db,
		getDeployEngine(),
		ctx.user.id,
		planned,
		tuning,
		"manual",
	);
	trackRollout(ctx, { action, resourceType: "composeStack", resourceId: stackId }, rollout.rest);
	return rollout.first;
}

/* ------------------------------------------------------ diff and redeploy */

export type RedeployInput = {
	id: string;
	source?: ComposeSourceUpdate | undefined;
	envText?: string | undefined;
	prune: boolean;
	deploy: boolean;
};

async function prepare(ctx: OrgContext, input: Pick<RedeployInput, "id" | "source" | "envText">) {
	const stack = await loadStack(ctx.repo, input.id);
	const { environment: env, project: proj } = await stackContext(ctx.repo, stack);
	const source = await readSource(ctx, updatedSource(stack, input.source));
	const envText = mergeEnvText(input.envText, decryptEnv(ctx, stack));
	const plan = planStack(
		{
			projectSlug: proj.slug,
			slug: stack.slug,
			nodeId: stack.nodeId,
			namePrefix: stack.namePrefix,
		},
		source,
		envText,
	);
	return { stack, env, source, envText, plan };
}

/** Dry run of `compose.redeploy`: what would be created, changed and removed, and which secrets change. */
export async function diffStackSource(
	ctx: OrgContext,
	input: Pick<RedeployInput, "id" | "source" | "envText">,
) {
	const { stack, env, source, plan } = await prepare(ctx, input);
	const existing = await stackServices(ctx.repo, stack.id);
	const changes = diffStack(plan, existing);
	const secrets: SecretChanges = plan.ok
		? await secretChanges(ctx, ctx.repo, env.id, stack, plan.secrets)
		: { create: [], update: [], remove: [] };
	return {
		sourceKind: source.kind,
		yaml: source.yaml,
		previousYaml: stack.yaml,
		changes: changes.map(changeDto),
		secrets,
		nameConflicts: await nameConflicts(
			ctx.deps.db,
			ctx.repo,
			env.id,
			plan.services.map((s) => s.name),
			stack.id,
		),
		...planDto(plan),
	};
}

type PruneFailure = { name: string; message: string };

export async function redeployStack(
	ctx: OrgContext,
	input: RedeployInput,
	tuning: RolloutTuning = DEFAULT_ROLLOUT_TUNING,
) {
	if (input.deploy) requirePermission(ctx, "service:deploy");
	if (input.prune) requirePermission(ctx, "service:delete");
	const { stack, env, source, envText, plan } = await prepare(ctx, input);
	assertPlanOk(plan);

	let applied: {
		changes: StackChange[];
		ids: Map<string, string>;
		secrets: SecretChanges;
	};
	try {
		applied = await ctx.withTx(async (tx, repo) => {
			const [locked] = await tx
				.select()
				.from(composeStack)
				.where(repo.where(composeStack, eq(composeStack.id, stack.id)))
				.for("update");
			const row = found(locked, "Stack");
			const existing = await stackServices(repo, row.id);
			const changes = diffStack(plan, existing);
			if (changes.some((c) => c.kind === "create")) requirePermission(ctx, "service:create");
			const taken = await nameConflicts(
				tx,
				repo,
				env.id,
				changes.filter((c) => c.kind === "create").map((c) => c.name),
				row.id,
			);
			if (taken.length > 0) {
				throw new AppError(
					"CONFLICT",
					`These services already exist in the environment: ${taken.join(", ")}.`,
				);
			}
			const secrets = await secretChanges(ctx, repo, env.id, row, plan.secrets);
			const managed = await applySecrets(ctx, repo, env.id, plan.secrets, secrets);

			const ids = new Map(existing.map((s) => [s.name, s.id]));
			for (const change of changes) {
				if (change.kind === "create") {
					const p = await provisionService(ctx, tx, repo, {
						environmentId: env.id,
						name: change.name,
						spec: change.spec,
						note: `Added by compose stack ${row.name}`,
					});
					await repo.update(service, { stackId: row.id }, eq(service.id, p.id));
					ids.set(change.name, p.id);
				} else if (change.kind === "update") {
					const { violations } = await evaluateSpec(ctx, repo, tx, env.id, change.spec, {
						excludeServiceId: change.serviceId,
					});
					assertNoErrors(violations);
					await applyServiceSpec(
						ctx,
						tx,
						repo,
						change.serviceId,
						change.spec,
						`Compose stack ${row.name} redeployed`,
					);
				}
			}
			await repo.update(
				composeStack,
				{
					yaml: source.yaml,
					sourceKind: source.kind,
					git: source.git,
					envText: encryptEnv(ctx, row.id, envText),
					managedSecrets: managed,
					updatedAt: new Date(),
				},
				eq(composeStack.id, row.id),
			);
			await audit.record(
				ctx,
				{
					action: "compose.redeploy",
					resourceType: "composeStack",
					resourceId: row.id,
					resourceName: row.name,
					metadata: {
						created: changes.filter((c) => c.kind === "create").map((c) => c.name),
						updated: changes.filter((c) => c.kind === "update").map((c) => c.name),
						unchanged: changes.filter((c) => c.kind === "unchanged").length,
						removedFromFile: changes.filter((c) => c.kind === "remove").map((c) => c.name),
						prune: input.prune,
						deploy: input.deploy,
						secretsCreated: secrets.create.length,
						secretsUpdated: secrets.update.length,
					},
				},
				tx,
			);
			return { changes, ids, secrets };
		});
	} catch (e) {
		await recordPolicyViolation(ctx, "compose.redeploy", stack.name, e);
		throw e;
	}

	const pruned: string[] = [];
	const pruneFailures: PruneFailure[] = [];
	const removed = applied.changes.filter((c) => c.kind === "remove");
	if (input.prune) {
		for (const c of removed) {
			if (c.kind !== "remove") continue;
			const outcome = await removeStackService(ctx, stack.id, stack.name, c.serviceId, c.name);
			if (outcome === null) pruned.push(c.name);
			else pruneFailures.push({ name: c.name, message: outcome });
		}
	}

	let deployments: QueuedDeployment[] = [];
	if (input.deploy) {
		const planned: PlannedService[] = plan.services.map((s) => ({
			id: applied.ids.get(s.name) ?? "",
			name: s.name,
			dependsOn: s.dependsOn,
		}));
		deployments = await rollOut(ctx, stack.id, "compose.redeploy", planned, tuning);
	}
	return {
		changes: applied.changes.map(changeDto),
		secrets: applied.secrets,
		/** Services that are no longer in the file and were left running (no `prune`). */
		removedFromFile: input.prune ? [] : removed.map((c) => c.name),
		pruned,
		pruneFailures,
		notes: plan.notes,
		warnings: plan.issues.filter((i) => i.severity === "warning"),
		deployments,
	};
}

/**
 * Takes one service of a stack off its node and deletes it. Returns null on success, or the reason it stayed
 * (a node that cannot be reached keeps the row, so nothing is orphaned silently).
 */
async function removeStackService(
	ctx: OrgContext,
	stackId: string,
	stackName: string,
	serviceId: string,
	name: string,
): Promise<string | null> {
	try {
		await getDeployEngine().teardown(serviceId, { purgeVolumes: false });
	} catch (e) {
		if (e instanceof AppError) return e.message;
		log.error({ err: e, serviceId, stackId }, "tearing down a stack service failed");
		return "The workload could not be removed from its node.";
	}
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(service, eq(service.id, serviceId));
		await audit.record(
			ctx,
			{
				action: "service.delete",
				resourceType: "service",
				resourceId: serviceId,
				resourceName: name,
				metadata: { teardown: true, purgeVolumes: false, stackId, stack: stackName, pruned: true },
			},
			tx,
		);
	});
	return null;
}

/* ---------------------------------------------------------------- delete */

export type DeleteInput = { id: string; purgeVolumes: boolean; force: boolean };

/**
 * Tears every service of the stack down (dependents first, reverse creation order), then removes the rows,
 * the secrets the stack created (unless something else uses them) and the stack. A service that cannot be
 * taken off its node stops the delete unless `force`; the services torn down before it stay stopped.
 */
export async function deleteStack(ctx: OrgContext, input: DeleteInput) {
	const stack = await loadStack(ctx.repo, input.id);
	const services = (await stackServices(ctx.repo, stack.id)).reverse();
	const failures: PruneFailure[] = [];
	for (const svc of services) {
		try {
			await getDeployEngine().teardown(svc.id, {
				purgeVolumes: input.purgeVolumes,
				force: input.force,
			});
		} catch (e) {
			if (!(e instanceof AppError)) throw e;
			failures.push({ name: svc.name, message: e.message });
		}
	}
	if (failures.length > 0 && !input.force) {
		throw new AppError(
			"CONFLICT",
			`These services could not be taken off their nodes: ${failures
				.map((f) => `${f.name} (${f.message})`)
				.join("; ")}. Fix that or delete with force.`,
		);
	}
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(
			service,
			inArray(
				service.id,
				services.map((s) => s.id),
			),
		);
		for (const name of stack.managedSecrets) {
			if (!(await referencedInEnvironment(repo, stack.environmentId, name))) {
				await repo.remove(
					secret,
					eq(secret.environmentId, stack.environmentId),
					eq(secret.name, name),
				);
			}
		}
		await audit.record(
			ctx,
			{
				action: "compose.delete",
				resourceType: "composeStack",
				resourceId: stack.id,
				resourceName: stack.name,
				metadata: {
					services: services.map((s) => s.name),
					purgeVolumes: input.purgeVolumes,
					forced: input.force,
				},
			},
			tx,
		);
		await repo.remove(composeStack, eq(composeStack.id, stack.id));
	});
	return { ok: true as const };
}

/* ------------------------------------------------------------------ read */

export async function stackDetail(ctx: OrgContext, id: string) {
	const stack = await loadStack(ctx.repo, id);
	const services = await stackServices(ctx.repo, stack.id);
	const latest =
		services.length === 0
			? []
			: await ctx.deps.db
					.selectDistinctOn([deployment.serviceId])
					.from(deployment)
					.where(
						and(
							eq(deployment.organizationId, ctx.org.orgId),
							inArray(
								deployment.serviceId,
								services.map((s) => s.id),
							),
						),
					)
					.orderBy(deployment.serviceId, desc(deployment.createdAt), desc(deployment.id));
	const byService = new Map(latest.map((d) => [d.serviceId, d]));
	return { stack, services, byService, envText: maskDotenv(decryptEnv(ctx, stack)) };
}
