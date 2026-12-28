import { sha256Hex } from "@wcws/crypto";
import { deployment, environment, instanceSetting, project, service, type Tx } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, canonicalize, hostname, slug } from "@wcws/shared";
import {
	getTemplate,
	type InstantiatedTemplate,
	instantiateTemplate,
	listTemplates,
	type TemplateDetail,
	type TemplateMeta,
} from "@wcws/templates";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { decodeCursor, encodeCursor, type Page } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found } from "../../util";
import { getOrgPolicy } from "../settings/service";
import { getDeployEngine } from "./engine-port";
import {
	insertSecrets,
	type ProvisionedService,
	provisionService,
	recordPolicyViolation,
} from "./provision";
import {
	DEFAULT_ROLLOUT_TUNING,
	type PlannedService,
	type QueuedDeployment,
	type RolloutTuning,
	startRollout,
} from "./rollout";

const log = getLogger("template");

const Id = z.string().min(1).max(64);

export const TemplateDeployInput = z.object({
	templateId: Id,
	environmentId: Id,
	nodeId: Id,
	/** Parent domain for generated hostnames; defaults to the organization's base domain, then `localhost`. */
	baseDomain: hostname.optional(),
	/** Explicit hostnames by slot (see `template.get` `domainSlots`). */
	domains: z.record(z.string().min(1).max(128), hostname).default({}),
	/** Lets one template be deployed twice into an environment. */
	namePrefix: slug.optional(),
	/** Repeating a request with the same key creates nothing new and answers with the first result. */
	idempotencyKey: z
		.string()
		.min(8)
		.max(128)
		.regex(/^[A-Za-z0-9_.:-]+$/, "letters, digits, dot, colon, dash and underscore")
		.optional(),
});
export type TemplateDeployInput = z.infer<typeof TemplateDeployInput>;

export type TemplateDeployResult = {
	templateId: string;
	services: Array<{ id: string; name: string; dependsOn: string[] }>;
	/** Names of the secrets generated for this deployment (never their values). */
	secretNames: string[];
	notes: string[];
	deployments: QueuedDeployment[];
	/** True when the idempotency key had been used before and nothing was created. */
	replayed: boolean;
};

/* ---------------------------------------------------------------- catalog */

export type TemplateListInput = { query?: string; tag?: string; limit: number; cursor?: string };

const matches = (t: TemplateMeta, query: string | undefined, tag: string | undefined): boolean => {
	if (tag && !t.tags.some((x) => x.toLowerCase() === tag.toLowerCase())) return false;
	if (!query) return true;
	const q = query.toLowerCase();
	return (
		t.name.toLowerCase().includes(q) ||
		t.id.toLowerCase().includes(q) ||
		t.tags.some((x) => x.toLowerCase().includes(q))
	);
};

/** Catalog order is by name; the cursor is the id of the last item of the previous page. */
export function searchTemplates(input: TemplateListInput): Page<TemplateMeta> {
	const all = listTemplates().filter((t) => matches(t, input.query, input.tag));
	let start = 0;
	if (input.cursor) {
		const { id } = decodeCursor(input.cursor);
		const at = all.findIndex((t) => t.id === id);
		if (at === -1) throw new AppError("BAD_REQUEST", "Invalid pagination cursor");
		start = at + 1;
	}
	const items = all.slice(start, start + input.limit);
	const last = items[items.length - 1];
	const more = start + input.limit < all.length;
	return { items, nextCursor: more && last ? encodeCursor(last.name, last.id) : null };
}

export type TemplateView = TemplateDetail & {
	/** Hostname slots that `template.deploy` accepts in `domains`, with the host used when none is given. */
	domainSlots: Array<{ key: string; service: string; port: number; defaultHost: string }>;
	/** Variables the platform generates on deployment: one secret per entry, never shown. */
	generatedSecrets: Array<{ service: string; env: string }>;
	notes: string[];
};

const views = new Map<string, TemplateView>();

/** What a deployment would create, from an instantiation with fixed inputs. Null for an unknown id. */
export function describeTemplate(id: string): TemplateView | null {
	const cached = views.get(id);
	if (cached) return cached;
	const detail = getTemplate(id);
	if (!detail) return null;
	let counter = 0;
	const preview = instantiateTemplate(id, {
		projectSlug: "preview",
		nodeId: "preview",
		random: () => Uint8Array.of(counter++ & 0xff),
	});
	const view: TemplateView = {
		...detail,
		domainSlots: preview.services.flatMap((s) =>
			(s.spec.domains ?? []).map((d) => ({
				key: `${s.name}:${d.port}`,
				service: s.name,
				port: d.port,
				defaultHost: d.host,
			})),
		),
		generatedSecrets: preview.services.flatMap((s) =>
			(s.spec.secretEnv ?? []).map((e) => ({ service: s.name, env: e.name })),
		),
		// Domain notes carry the preview hostnames, which are meaningless before a real deployment.
		notes: preview.notes.filter((n) => !n.startsWith("Domain for ")),
	};
	views.set(id, view);
	return view;
}

/* ------------------------------------------------------------- deployment */

const IDEMPOTENCY_PREFIX = "template.deploy:";
const IDEMPOTENCY_TTL_DAYS = 7;

const StoredResultSchema = z.object({
	templateId: z.string(),
	services: z.array(z.object({ id: z.string(), name: z.string(), dependsOn: z.array(z.string()) })),
	secretNames: z.array(z.string()),
	notes: z.array(z.string()),
});
type StoredResult = z.infer<typeof StoredResultSchema>;

const StoredDeploySchema = z.object({
	requestHash: z.string(),
	state: z.enum(["pending", "done"]),
	result: StoredResultSchema.optional(),
});
type StoredDeploy = z.infer<typeof StoredDeploySchema>;

const requestHash = (templateId: string, input: TemplateDeployInput, baseDomain: string | null) =>
	sha256Hex(
		canonicalize({
			templateId,
			environmentId: input.environmentId,
			nodeId: input.nodeId,
			baseDomain,
			domains: input.domains,
			namePrefix: input.namePrefix ?? null,
		}),
	);

async function readStored(ctx: OrgContext, key: string): Promise<StoredDeploy | null> {
	const row = (
		await ctx.deps.db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, ctx.org.orgId),
					eq(instanceSetting.key, IDEMPOTENCY_PREFIX + key),
				),
			)
			.limit(1)
	)[0];
	if (!row) return null;
	const parsed = StoredDeploySchema.safeParse(row.value);
	if (!parsed.success)
		throw new AppError("INTERNAL", "The stored idempotency record is unreadable");
	return parsed.data;
}

/**
 * Claim the idempotency key inside the deploy transaction. The unique index on (organization, key)
 * makes a concurrent duplicate wait for this transaction and then see its committed result.
 * Returns false when another request already owns the key.
 */
async function claimKey(ctx: OrgContext, tx: Tx, key: string, hash: string): Promise<boolean> {
	await tx
		.delete(instanceSetting)
		.where(
			and(
				eq(instanceSetting.organizationId, ctx.org.orgId),
				sql`${instanceSetting.key} like ${`${IDEMPOTENCY_PREFIX}%`}`,
				lt(instanceSetting.updatedAt, new Date(Date.now() - IDEMPOTENCY_TTL_DAYS * 86_400_000)),
			),
		);
	const claimed = await tx
		.insert(instanceSetting)
		.values({
			organizationId: ctx.org.orgId,
			key: IDEMPOTENCY_PREFIX + key,
			value: { requestHash: hash, state: "pending" } satisfies StoredDeploy,
		})
		.onConflictDoNothing({
			target: [instanceSetting.organizationId, instanceSetting.key],
			where: sql`organization_id is not null`,
		})
		.returning({ id: instanceSetting.id });
	return claimed.length > 0;
}

const templateAudit = (templateId: string): RolloutAudit => ({
	action: "template.deploy",
	resourceType: "template",
	resourceId: templateId,
});

/** Run background rollouts to completion in tests and at shutdown; they are never awaited by a request. */
const inflight = new Set<Promise<void>>();
export async function settleRollouts(): Promise<void> {
	while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

export type DeployContext = Pick<
	OrgContext,
	"deps" | "requestId" | "ip" | "userAgent" | "user" | "org" | "apiKeyId"
>;

/** What the audit entry of a background rollout is recorded against. */
export type RolloutAudit = {
	action: "template.deploy" | "compose.create" | "compose.redeploy";
	resourceType: string;
	resourceId: string;
};

/** Records the services of a rollout that could not be queued (levels after the first run in the background). */
export function trackRollout(
	ctx: DeployContext,
	target: RolloutAudit,
	rest: Promise<QueuedDeployment[]>,
): void {
	const work = rest
		.then(async (results) => {
			const failed = results.filter((r) => r.state === "failed");
			if (failed.length === 0) return;
			await audit.record(ctx, {
				action: target.action,
				resourceType: target.resourceType,
				resourceId: target.resourceId,
				metadata: {
					phase: "rollout",
					failures: failed.map((f) => ({ service: f.name, message: f.error })),
				},
			});
		})
		.catch((err: unknown) => log.error({ err, target }, "recording the rollout failed"))
		.finally(() => inflight.delete(work));
	inflight.add(work);
}

async function loadStoredServices(
	ctx: OrgContext,
	stored: NonNullable<StoredDeploy["result"]>,
): Promise<PlannedService[]> {
	const rows = await ctx.repo.select(
		service,
		inArray(
			service.id,
			stored.services.map((s) => s.id),
		),
	);
	const live = new Set(rows.map((r) => r.id));
	return stored.services.filter((s) => live.has(s.id));
}

/**
 * Replay of a finished request: nothing is created. Services that never got a deployment (the first
 * attempt was cut off between commit and queueing) are deployed now, so a retry always converges.
 */
async function replay(
	ctx: OrgContext,
	stored: StoredDeploy,
	tuning: RolloutTuning,
): Promise<TemplateDeployResult> {
	const result = stored.result;
	if (!result) throw new AppError("CONFLICT", "The first request with this key is still running");
	const planned = await loadStoredServices(ctx, result);
	const deployed = new Set(
		(
			await ctx.deps.db
				.select({ serviceId: deployment.serviceId })
				.from(deployment)
				.where(
					inArray(
						deployment.serviceId,
						planned.map((s) => s.id),
					),
				)
		).map((r) => r.serviceId),
	);
	const missing = planned.filter((s) => !deployed.has(s.id));
	let deployments: QueuedDeployment[] = [];
	if (missing.length > 0) {
		const rollout = await startRollout(
			ctx.deps.db,
			getDeployEngine(),
			ctx.user.id,
			missing.map((s) => ({
				...s,
				dependsOn: s.dependsOn.filter((d) => missing.some((m) => m.name === d)),
			})),
			tuning,
		);
		deployments = rollout.first;
		trackRollout(ctx, templateAudit(result.templateId), rollout.rest);
	}
	return { ...result, deployments, replayed: true };
}

export async function deployTemplate(
	ctx: OrgContext,
	input: TemplateDeployInput,
	tuning: RolloutTuning = DEFAULT_ROLLOUT_TUNING,
): Promise<TemplateDeployResult> {
	for (const needed of ["service:create", "secret:create"] as const) {
		if (!ctx.perms.has(needed)) {
			throw new AppError("FORBIDDEN", "You do not have permission to do this");
		}
	}
	if (!getTemplate(input.templateId)) {
		throw new AppError("NOT_FOUND", `Template "${input.templateId}" does not exist.`);
	}
	const env = found(
		await ctx.repo.selectOne(environment, eq(environment.id, input.environmentId)),
		"Environment",
	);
	const proj = found(await ctx.repo.selectOne(project, eq(project.id, env.projectId)), "Project");
	const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
	const baseDomain = input.baseDomain ?? policy.baseDomain;
	const hash = requestHash(input.templateId, input, baseDomain);

	if (input.idempotencyKey) {
		const stored = await readStored(ctx, input.idempotencyKey);
		if (stored) {
			if (stored.requestHash !== hash) {
				throw new AppError("CONFLICT", "This idempotency key was used for a different request");
			}
			return replay(ctx, stored, tuning);
		}
	}

	// Throws for unknown domain slots, unsupported constructs and bad names before anything is stored.
	const built: InstantiatedTemplate = instantiateTemplate(input.templateId, {
		projectSlug: proj.slug,
		nodeId: input.nodeId,
		...(baseDomain ? { baseDomain } : {}),
		domains: input.domains,
		...(input.namePrefix ? { namePrefix: input.namePrefix } : {}),
	});

	let result: StoredResult;
	try {
		result = await ctx.withTx(async (tx, repo) => {
			if (input.idempotencyKey && !(await claimKey(ctx, tx, input.idempotencyKey, hash))) {
				throw new AppError("CONFLICT", "A request with this idempotency key is already running");
			}
			await insertSecrets(ctx, repo, env.id, built.generatedSecrets);
			const out: ProvisionedService[] = [];
			for (const s of built.services) {
				out.push(
					await provisionService(ctx, tx, repo, {
						environmentId: env.id,
						name: s.name,
						spec: s.spec,
						note: `Created from template ${input.templateId}`,
					}),
				);
			}
			const stored: StoredResult = {
				templateId: input.templateId,
				services: out.map((p, i) => ({
					id: p.id,
					name: p.name,
					dependsOn: built.services[i]?.dependsOn ?? [],
				})),
				secretNames: built.generatedSecrets.map((s) => s.name),
				notes: built.notes,
			};
			if (input.idempotencyKey) {
				await tx
					.update(instanceSetting)
					.set({
						value: { requestHash: hash, state: "done", result: stored } satisfies StoredDeploy,
						updatedAt: new Date(),
					})
					.where(
						and(
							eq(instanceSetting.organizationId, ctx.org.orgId),
							eq(instanceSetting.key, IDEMPOTENCY_PREFIX + input.idempotencyKey),
						),
					);
			}
			await audit.record(
				ctx,
				{
					action: "template.deploy",
					resourceType: "template",
					resourceId: input.templateId,
					metadata: {
						environmentId: env.id,
						nodeId: input.nodeId,
						serviceIds: out.map((p) => p.id),
						serviceNames: out.map((p) => p.name),
						secretCount: built.generatedSecrets.length,
					},
				},
				tx,
			);
			return stored;
		});
	} catch (e) {
		await recordPolicyViolation(ctx, "template.deploy", input.templateId, e);
		// Two identical requests raced: the loser sees the winner's committed result.
		if (input.idempotencyKey && e instanceof AppError && e.code === "CONFLICT") {
			const stored = await readStored(ctx, input.idempotencyKey);
			if (stored?.state === "done" && stored.requestHash === hash)
				return replay(ctx, stored, tuning);
		}
		throw e;
	}

	const rollout = await startRollout(
		ctx.deps.db,
		getDeployEngine(),
		ctx.user.id,
		result.services,
		tuning,
	);
	trackRollout(ctx, templateAudit(input.templateId), rollout.rest);
	return { ...result, deployments: rollout.first, replayed: false };
}
