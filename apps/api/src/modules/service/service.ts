import { sha256Hex } from "@wcws/crypto";
import {
	type DbOrTx,
	environment,
	gitProvider,
	node,
	registry,
	type ScopedRepo,
	secret,
	service,
	serviceRevision,
	type Tx,
	upload,
} from "@wcws/db";
import {
	AppError,
	canonicalize,
	evaluateServiceSpecPolicy,
	hasErrors,
	newId,
	registryMatchesImage,
	type ServiceSpec,
	type Violation,
} from "@wcws/shared";
import { and, eq, inArray, max, ne, sql } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { found } from "../../util";
import { gitProviderHost, repoUrlMatchesProvider } from "../gitProvider/service";
import { getOrgPolicy, toPolicyContext } from "../settings/service";
import { singleServerDnsViolations } from "./dns-challenge";
import { reservedHostViolations } from "./reserved-hosts";
import { evaluateRoutingRules } from "./routing-rules";

export const specHash = (spec: ServiceSpec): string => sha256Hex(canonicalize(spec));

export type Evaluation = {
	environment: typeof environment.$inferSelect;
	violations: Violation[];
};

/** Every environment secret a spec points at, with the field that names it. */
function referencedSecrets(spec: ServiceSpec): { path: string; secretName: string }[] {
	return [
		...spec.secretEnv.map((s, i) => ({
			path: `secretEnv.${i}.secretName`,
			secretName: s.secretName,
		})),
		...(spec.basicAuth?.users ?? []).map((u, i) => ({
			path: `basicAuth.users.${i}.secretName`,
			secretName: u.secretName,
		})),
		...spec.configMounts.flatMap((m, mi) =>
			m.files.flatMap((f, fi) =>
				f.secret === true
					? [{ path: `configMounts.${mi}.files.${fi}.secretName`, secretName: f.secretName }]
					: [],
			),
		),
		...(spec.source.type !== "image" && spec.source.build.type === "dockerfile"
			? (spec.source.build.argSecrets ?? []).map((s, i) => ({
					path: `source.build.argSecrets.${i}.secretName`,
					secretName: s.secretName,
				}))
			: []),
	];
}

/** The distinct environment secret names a spec points at (names only, never values). */
export const referencedSecretNames = (spec: ServiceSpec): string[] => [
	...new Set(referencedSecrets(spec).map((r) => r.secretName)),
];

const err = (code: string, path: string, message: string): Violation => ({
	code,
	severity: "error",
	path,
	message,
});

/** A link names a database service of the same environment; the lookup is scoped, so another environment never matches. */
async function databaseLinkViolations(
	repo: ScopedRepo,
	environmentId: string,
	spec: ServiceSpec,
): Promise<Violation[]> {
	if (spec.databaseLinks.length === 0) return [];
	const names = [...new Set(spec.databaseLinks.map((l) => l.service))];
	const have = new Set(
		(
			await repo.query(service, {
				where: [
					eq(service.environmentId, environmentId),
					eq(service.kind, "database"),
					inArray(service.name, names),
				],
			})
		).map((s) => s.name),
	);
	return spec.databaseLinks.flatMap((l, i) =>
		have.has(l.service)
			? []
			: [
					err(
						"DATABASE_NOT_FOUND",
						`databaseLinks.${i}.service`,
						`Database ${l.service} does not exist in this environment.`,
					),
				],
	);
}

/** Audit metadata for a spec's database links: the variable and database names only, never a value. */
export const databaseLinkAudit = (
	spec: ServiceSpec,
): { databaseLinks?: { env: string; service: string }[] } =>
	spec.databaseLinks.length === 0
		? {}
		: { databaseLinks: spec.databaseLinks.map((l) => ({ env: l.env, service: l.service })) };

/**
 * Everything that must hold before a spec may be stored: organization policy, plus that the node,
 * registry, git provider and referenced secrets really exist in this organization, the pod
 * security profile fits the environment, and no domain is already claimed by another service.
 * `service.create`, `service.update` and `service.preflight` all share this one function.
 */
export async function evaluateSpec(
	ctx: Pick<OrgContext, "deps" | "org">,
	repo: ScopedRepo,
	db: DbOrTx,
	environmentId: string,
	spec: ServiceSpec,
	opts: { excludeServiceId?: string } = {},
): Promise<Evaluation> {
	const env = found(
		await repo.selectOne(environment, eq(environment.id, environmentId)),
		"Environment",
	);
	const policy = await getOrgPolicy(db, ctx.org.orgId);
	const violations = evaluateServiceSpecPolicy(spec, toPolicyContext(policy));

	const targetNode = await repo.selectOne(node, eq(node.id, spec.nodeId));
	if (!targetNode)
		violations.push(err("NODE_NOT_FOUND", "nodeId", "The target node does not exist."));
	else if (targetNode.status === "revoked") {
		violations.push(err("NODE_REVOKED", "nodeId", `Node ${targetNode.name} is revoked.`));
	}
	if (targetNode && spec.scaling?.sleep.enabled === true) {
		if (targetNode.runtime === "kubernetes") {
			violations.push(
				err(
					"SLEEP_UNSUPPORTED_NODE",
					"scaling.sleep.enabled",
					`Node ${targetNode.name} runs Kubernetes, where nothing could wake a sleeping service. Autoscaling between 1 and the maximum works there; turn sleep off, or place the service on a Docker node.`,
				),
			);
		} else if (!targetNode.capabilities.includes("sleep")) {
			violations.push(
				err(
					"SLEEP_NODE_NEEDS_UPDATE",
					"scaling.sleep.enabled",
					`The agent on node ${targetNode.name} does not run the waker yet. Update the agent, then turn sleep on.`,
				),
			);
		}
	}

	if (spec.source.type === "image" && spec.source.registryId) {
		const reg = await repo.selectOne(registry, eq(registry.id, spec.source.registryId));
		if (!reg)
			violations.push(
				err("REGISTRY_NOT_FOUND", "source.registryId", "The registry does not exist."),
			);
		else if (!registryMatchesImage(reg.host, spec.source.image)) {
			violations.push(
				err(
					"REGISTRY_HOST_MISMATCH",
					"source.registryId",
					`The image is not on the registry's host (${reg.host}), so its credentials cannot be used.`,
				),
			);
		}
	}
	if (spec.source.type === "git" && spec.source.gitProviderId) {
		const gp = await repo.selectOne(gitProvider, eq(gitProvider.id, spec.source.gitProviderId));
		if (!gp)
			violations.push(
				err("GIT_PROVIDER_NOT_FOUND", "source.gitProviderId", "The git provider does not exist."),
			);
		else if (!repoUrlMatchesProvider(spec.source.repoUrl, gp)) {
			violations.push(
				err(
					"GIT_HOST_MISMATCH",
					"source.repoUrl",
					`The repository is not on the git provider's host (${gitProviderHost(gp) ?? "unknown"}), so its token cannot be used.`,
				),
			);
		}
	}

	if (spec.source.type === "upload") {
		const stored = await repo.selectOne(upload, eq(upload.id, spec.source.uploadId));
		if (!stored) {
			violations.push(
				err(
					"UPLOAD_NOT_FOUND",
					"source.uploadId",
					"The uploaded archive does not exist (it may have been deleted). Upload the source again.",
				),
			);
		}
	}

	const refs = referencedSecrets(spec);
	const wanted = [...new Set(refs.map((r) => r.secretName))];
	if (wanted.length > 0) {
		const have = new Set(
			(
				await repo.query(secret, {
					where: [eq(secret.environmentId, env.id), inArray(secret.name, wanted)],
				})
			).map((s) => s.name),
		);
		for (const r of refs) {
			if (!have.has(r.secretName)) {
				violations.push(
					err(
						"SECRET_NOT_FOUND",
						r.path,
						`Secret ${r.secretName} does not exist in this environment.`,
					),
				);
			}
		}
	}
	violations.push(...(await databaseLinkViolations(repo, env.id, spec)));
	violations.push(
		...(await evaluateEnvironmentRules(db, env, spec, {
			...opts,
			reservedHosts: ctx.deps.config.reservedHosts,
			singleServer: ctx.deps.config.singleServer,
		})),
	);
	violations.push(...(await domainShadowViolations(db, spec, policy, opts)));
	return { environment: env, violations };
}

/** Whether `path` is `base` or sits under it on a segment boundary: `/login` is under `/`, `/apple` is not under `/app`. */
function pathIsUnder(path: string, base: string): boolean {
	const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
	const [p, b] = [trim(path), trim(base)];
	return b === "/" || p === b || p.startsWith(`${b}/`);
}

/**
 * Rejects a NEW domain whose host another service already serves at a shorter path. The router with the longer path
 * wins, so `app.example.com/login` on one service would take over that part of `app.example.com/` on another: capture,
 * not a setup. Only domains that are new compared with the stored service are checked (create and update), so routes
 * that exist keep working, and the organization can allow path-split setups with `allowDomainPathSplit`. The message
 * says nothing about whose route it is.
 */
async function domainShadowViolations(
	db: DbOrTx,
	spec: ServiceSpec,
	policy: { allowDomainPathSplit: boolean },
	opts: { excludeServiceId?: string },
): Promise<Violation[]> {
	if (policy.allowDomainPathSplit || spec.domains.length === 0) return [];
	const stored = opts.excludeServiceId
		? (
				await db
					.select({ spec: service.spec })
					.from(service)
					.where(eq(service.id, opts.excludeServiceId))
					.limit(1)
			)[0]
		: undefined;
	const had = new Set((stored?.spec.domains ?? []).map((d) => `${d.host}${d.path}`));
	const violations: Violation[] = [];
	for (const [i, d] of spec.domains.entries()) {
		if (had.has(`${d.host}${d.path}`)) continue;
		const others = await db
			.select({ spec: service.spec })
			.from(service)
			.where(
				and(
					sql`${service.spec} -> 'domains' @> ${JSON.stringify([{ host: d.host }])}::jsonb`,
					opts.excludeServiceId ? ne(service.id, opts.excludeServiceId) : undefined,
				),
			)
			.limit(200);
		const shadows = others.some((o) =>
			o.spec.domains.some(
				(od) => od.host === d.host && od.path !== d.path && pathIsUnder(d.path, od.path),
			),
		);
		if (shadows) {
			violations.push(
				err(
					"DOMAIN_SHADOWS_ROUTE",
					`domains.${i}.path`,
					`${d.host}${d.path} would take over part of a route that another service already serves on ${d.host}. Use a host name of your own. An organization that wants services to share a host at different paths can allow it under Settings, Policy.`,
				),
			);
		}
	}
	return violations;
}

/**
 * Rules that depend on the environment and on other services: the pod security ceiling, domain
 * uniqueness, redirect hosts, published ports and certificates, and the hosts the control plane keeps for itself.
 * Shared by `evaluateSpec` and the deploy pipeline, so rollbacks and previews cannot skip them.
 */
export async function evaluateEnvironmentRules(
	db: DbOrTx,
	env: typeof environment.$inferSelect,
	spec: ServiceSpec,
	opts: {
		excludeServiceId?: string;
		reservedHosts?: readonly string[];
		/** The control plane's own server also runs apps: see `singleServerDnsViolations`. */
		singleServer?: boolean;
	} = {},
): Promise<Violation[]> {
	const violations: Violation[] = [...reservedHostViolations(spec, opts.reservedHosts ?? [])];
	if (opts.singleServer) {
		violations.push(...(await singleServerDnsViolations(db, env.organizationId, spec)));
	}
	if (spec.security.profile === "baseline" && env.podSecurity === "restricted") {
		violations.push(
			err(
				"PROFILE_EXCEEDS_ENVIRONMENT",
				"security.profile",
				"The environment enforces the restricted profile, which rejects baseline workloads.",
			),
		);
	}

	for (const [i, d] of spec.domains.entries()) {
		if (await domainInUse(db, d.host, d.path, opts)) {
			violations.push(
				err(
					"DOMAIN_IN_USE",
					`domains.${i}.host`,
					`${d.host}${d.path} is already used by another service.`,
				),
			);
		}
	}
	violations.push(...(await evaluateRoutingRules(db, env, spec, opts)));
	return violations;
}

/** Whether any service (in any environment) already serves exactly this host and path. */
export async function domainInUse(
	db: DbOrTx,
	host: string,
	path: string,
	opts: { excludeServiceId?: string } = {},
): Promise<boolean> {
	const clash = await db
		.select({ id: service.id })
		.from(service)
		.where(
			and(
				sql`${service.spec} -> 'domains' @> ${JSON.stringify([{ host, path }])}::jsonb`,
				opts.excludeServiceId ? ne(service.id, opts.excludeServiceId) : undefined,
			),
		)
		.limit(1);
	return clash.length > 0;
}

/** Throw a POLICY_VIOLATION whose message lists every blocking violation (safe, user-facing text). */
export function assertNoErrors(violations: Violation[]): void {
	if (!hasErrors(violations)) return;
	const blocking = violations.filter((v) => v.severity === "error");
	throw new AppError(
		"POLICY_VIOLATION",
		`Spec rejected: ${blocking.map((v) => `${v.path}: ${v.message}`).join(" ")}`,
		{ codes: blocking.map((v) => v.code) },
	);
}

export const serviceKind = (spec: ServiceSpec): "app" | "database" =>
	spec.database ? "database" : "app";

/** Top-level spec keys whose value differs, for audit metadata (never the values themselves). */
export function changedSpecKeys(before: ServiceSpec, after: ServiceSpec): string[] {
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...keys]
		.filter(
			(k) =>
				canonicalize((before as Record<string, unknown>)[k]) !==
				canonicalize((after as Record<string, unknown>)[k]),
		)
		.sort();
}

export type AppliedSpec = {
	row: typeof service.$inferSelect;
	revision: number;
	/** False when the spec was identical to the current revision and nothing was written. */
	changed: boolean;
};

/**
 * Stores a new spec for a service: locks the row so revision numbers stay gap-free, skips an identical
 * spec, otherwise writes the next immutable revision, points the service at it and audits the change.
 * The caller has already evaluated the policy for `spec`. Shared by `service.update` and compose stacks.
 */
export async function applyServiceSpec(
	ctx: OrgContext,
	tx: Tx,
	repo: ScopedRepo,
	serviceId: string,
	spec: ServiceSpec,
	note: string,
): Promise<AppliedSpec> {
	const [locked] = await tx
		.select()
		.from(service)
		.where(repo.where(service, eq(service.id, serviceId)))
		.for("update");
	const row = found(locked, "Service");
	if ((row.spec.database === undefined) !== (spec.database === undefined)) {
		throw new AppError("BAD_REQUEST", "A service cannot switch between app and database");
	}
	const hash = specHash(spec);
	const last = (
		await tx
			.select({ n: max(serviceRevision.number) })
			.from(serviceRevision)
			.where(eq(serviceRevision.serviceId, row.id))
	)[0]?.n;
	const lastRevision = row.currentRevisionId
		? await repo.selectOne(serviceRevision, eq(serviceRevision.id, row.currentRevisionId))
		: undefined;
	if (lastRevision && lastRevision.specHash === hash) {
		return { row, revision: lastRevision.number, changed: false };
	}
	const number = (last ?? 0) + 1;
	const revisionId = newId("rev");
	await repo.insert(serviceRevision, {
		id: revisionId,
		serviceId: row.id,
		number,
		spec,
		specHash: hash,
		note,
		createdBy: ctx.user.id,
	});
	const [updated] = await repo.update(
		service,
		{
			spec,
			kind: serviceKind(spec),
			nodeId: spec.nodeId,
			currentRevisionId: revisionId,
			updatedAt: new Date(),
		},
		eq(service.id, row.id),
	);
	await audit.record(
		ctx,
		{
			action: "service.update",
			resourceType: "service",
			resourceId: row.id,
			resourceName: row.name,
			metadata: {
				revision: number,
				changed: changedSpecKeys(row.spec, spec),
				...databaseLinkAudit(spec),
			},
		},
		tx,
	);
	return { row: found(updated, "Service"), revision: number, changed: true };
}

/**
 * Evaluates the policy for a replacement spec, audits a refusal, and stores the spec as the next revision.
 * `service.update` and the database settings that edit a spec (external access) go through here, so both get the
 * same checks. `attempted` names the action in the audit entry of a refusal.
 */
export async function updateServiceSpec(
	ctx: OrgContext,
	serviceId: string,
	spec: ServiceSpec,
	note: string,
	attempted = "service.update",
): Promise<AppliedSpec> {
	const current = found(await ctx.repo.selectOne(service, eq(service.id, serviceId)), "Service");
	const { violations } = await evaluateSpec(
		ctx,
		ctx.repo,
		ctx.deps.db,
		current.environmentId,
		spec,
		{ excludeServiceId: current.id },
	);
	if (hasErrors(violations)) {
		await audit.record(ctx, {
			action: "policy.violation",
			resourceType: "service",
			resourceId: current.id,
			resourceName: current.name,
			metadata: {
				attempted,
				codes: violations.filter((v) => v.severity === "error").map((v) => v.code),
			},
		});
		assertNoErrors(violations);
	}
	return ctx.withTx((tx, repo) => applyServiceSpec(ctx, tx, repo, serviceId, spec, note));
}
