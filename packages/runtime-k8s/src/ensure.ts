import { getLogger } from "@wcws/logger";
import { LABELS, scopeName } from "@wcws/runtime";
import type { DesiredWorkload, WorkloadRef } from "@wcws/shared";
import { isNotFound, type Kind } from "./api";
import type { Ctx } from "./context";
import { buildConfigObjects, configObjectNames } from "./manifests/config";
import { refOf } from "./manifests/ref";
import {
	buildBasicAuthSecret,
	buildIngresses,
	buildRedirectIngresses,
	buildTlsSecrets,
	buildWeightedRouting,
	type RoutingOptions,
	routingMiddlewares,
} from "./manifests/routing";
import {
	buildLimitRange,
	buildNamespace,
	buildNetworkPolicies,
	buildResourceQuota,
	type PodSecurityLevel,
	scopeLabels,
} from "./manifests/scope";
import {
	buildEnvSecret,
	buildPublishedPolicy,
	buildPublishedService,
	buildPullSecret,
	buildPvcs,
	buildService,
	buildServiceAccount,
} from "./manifests/workload";
import {
	ANNOTATIONS,
	CANARY_LABEL,
	OBJECT_KIND_LABEL,
	OBJECT_KINDS,
	objectNames,
	workloadSelector,
} from "./names";
import { parseQuantity } from "./quantity";

const log = getLogger("runtime-k8s");

export const TRAEFIK_API = "traefik.io/v1alpha1";

/**
 * The namespace takes the weakest profile any workload in it needs. It tightens again on its own
 * once the last baseline workload is gone or redeployed as restricted.
 */
async function enforceLevel(
	ctx: Ctx,
	desired: DesiredWorkload,
	namespace: string,
): Promise<PodSecurityLevel> {
	if (desired.podSecurityEnforce === "baseline") return "baseline";
	const others = await ctx.api.list("Deployment", {
		namespace,
		labelSelector: `${LABELS.managed}=true`,
	});
	const needsBaseline = others.some(
		(d) =>
			d.metadata?.labels?.[LABELS.workloadId] !== desired.workloadId &&
			d.metadata?.annotations?.[ANNOTATIONS.podSecurityEnforce] === "baseline",
	);
	return needsBaseline ? "baseline" : "restricted";
}

/** Namespace, Pod Security labels, quota, limit range and the default-deny policy set. */
export async function ensureScope(ctx: Ctx, desired: DesiredWorkload): Promise<string> {
	const ref = refOf(desired);
	const namespace = scopeName(ref);
	const labels = scopeLabels(ref);
	const level = await enforceLevel(ctx, desired, namespace);

	await ctx.api.apply("Namespace", buildNamespace(ref, namespace, level));
	await ctx.api.apply("ResourceQuota", buildResourceQuota(namespace, ctx.cfg.quota, labels));
	await ctx.api.apply("LimitRange", buildLimitRange(namespace, labels));
	for (const policy of buildNetworkPolicies(namespace, ctx.cfg, labels)) {
		await ctx.api.apply("NetworkPolicy", policy);
	}
	return namespace;
}

export type Support = { hasEnvSecret: boolean; hasPullSecret: boolean };

/** Refuses to adopt same-named objects that belong to a different workload. */
export async function assertNotForeign(ctx: Ctx, desired: DesiredWorkload): Promise<void> {
	const ref = refOf(desired);
	const namespace = scopeName(ref);
	const checks: [Kind, string][] = [
		["Deployment", objectNames.primary(ref)],
		["Service", objectNames.primary(ref)],
		["Service", objectNames.published(ref)],
	];
	for (const [kind, name] of checks) {
		const existing = await ctx.api.get(kind, name, namespace);
		const owner = existing?.metadata?.labels?.[LABELS.workloadId];
		if (
			existing &&
			owner !== undefined &&
			owner !== desired.workloadId &&
			existing.metadata?.labels?.[LABELS.managed] === "true"
		) {
			throw new Error(
				`${kind} ${name} in ${namespace} belongs to another workload (${owner}); choose a different name`,
			);
		}
	}
}

export async function ensureSupport(ctx: Ctx, desired: DesiredWorkload): Promise<Support> {
	const ref = refOf(desired);
	const namespace = scopeName(ref);

	const pull = buildPullSecret(desired);
	if (pull) await ctx.api.apply("Secret", pull);
	else await ctx.api.delete("Secret", objectNames.pullSecret(ref), namespace);

	const hasEnvSecret = Object.keys(desired.secrets).length > 0;
	if (hasEnvSecret) await ctx.api.apply("Secret", buildEnvSecret(desired));
	else await ctx.api.delete("Secret", objectNames.envSecret(ref), namespace);

	await ctx.api.apply("ServiceAccount", buildServiceAccount(desired, pull !== undefined));

	// Config objects and credentials exist before any pod or router refers to them.
	for (const c of buildConfigObjects(desired)) {
		if (c.kind === "Secret") await ctx.api.apply("Secret", c.object);
		else await ctx.api.apply("ConfigMap", c.object);
	}
	const basicAuth = buildBasicAuthSecret(desired);
	if (basicAuth) await ctx.api.apply("Secret", basicAuth);
	else await ctx.api.delete("Secret", objectNames.basicAuth(ref), namespace);
	for (const tls of buildTlsSecrets(desired)) await ctx.api.apply("Secret", tls);

	for (const pvc of buildPvcs(desired)) {
		const name = pvc.metadata?.name ?? "";
		const existing = await ctx.api.get("PersistentVolumeClaim", name, namespace);
		const want = parseQuantity(pvc.spec?.resources?.requests?.storage ?? "0");
		const have = parseQuantity(existing?.spec?.resources?.requests?.storage ?? "0");
		if (existing && have >= want) {
			if (have > want)
				log.warn({ pvc: name, namespace }, "volume is larger than requested; volumes never shrink");
			continue;
		}
		await ctx.api.apply("PersistentVolumeClaim", pvc);
	}
	return { hasEnvSecret, hasPullSecret: pull !== undefined };
}

export async function applyService(
	ctx: Ctx,
	desired: DesiredWorkload,
	deployment: string,
): Promise<void> {
	const ref = refOf(desired);
	const service = buildService(desired, deployment);
	if (service) await ctx.api.apply("Service", service);
	else await ctx.api.delete("Service", objectNames.primary(ref), scopeName(ref));

	const published = buildPublishedService(desired, deployment);
	const policy = buildPublishedPolicy(desired);
	if (published && policy) {
		await ctx.api.apply("NetworkPolicy", policy);
		await ctx.api.apply("Service", published);
	} else {
		await ctx.api.delete("Service", objectNames.published(ref), scopeName(ref));
		await ctx.api.delete("NetworkPolicy", objectNames.published(ref), scopeName(ref));
	}
}

/**
 * Deletes hashed config objects and TLS secrets the current spec no longer names. Called once the new
 * pods serve (the old ones may still need their objects until then, and a rollback needs them).
 */
export async function pruneSuperseded(ctx: Ctx, desired: DesiredWorkload): Promise<void> {
	const ref = refOf(desired);
	const namespace = scopeName(ref);
	const kindSelector = (kind: string) => `${workloadSelector(ref)},${OBJECT_KIND_LABEL}=${kind}`;
	const config = configObjectNames(desired);
	await deleteExcept(
		ctx,
		"ConfigMap",
		namespace,
		kindSelector(OBJECT_KINDS.config),
		config.configMaps,
	);
	await deleteExcept(ctx, "Secret", namespace, kindSelector(OBJECT_KINDS.config), config.secrets);
	await deleteExcept(
		ctx,
		"Secret",
		namespace,
		kindSelector(OBJECT_KINDS.tls),
		new Set(buildTlsSecrets(desired).map((t) => t.metadata?.name ?? "")),
	);
}

async function listOptional<K extends Kind>(
	ctx: Ctx,
	kind: K,
	namespace: string,
	selector: string,
) {
	try {
		return await ctx.api.list(kind, { namespace, labelSelector: selector });
	} catch (e) {
		if (isNotFound(e)) return [];
		throw e;
	}
}

async function deleteExcept(
	ctx: Ctx,
	kind: Kind,
	namespace: string,
	selector: string,
	keep: Set<string>,
) {
	for (const o of await listOptional(ctx, kind, namespace, selector)) {
		const name = o.metadata?.name;
		if (name && !keep.has(name)) await ctx.api.delete(kind, name, namespace);
	}
}

type RoutingMode = { kind: "plain" } | { kind: "canary"; percent: number; syncIngresses?: boolean };

export async function hasTraefikCrds(ctx: Ctx): Promise<boolean> {
	return ctx.api.hasApi(TRAEFIK_API);
}

/**
 * Makes the cluster's routing objects match the desired domains. Plain mode uses Ingress; canary mode
 * swaps in IngressRoute and a weighted TraefikService (same hosts), and removes the Ingresses.
 */
export async function ensureRouting(
	ctx: Ctx,
	desired: DesiredWorkload,
	mode: RoutingMode,
): Promise<void> {
	const ref = refOf(desired);
	const namespace = scopeName(ref);
	const selector = workloadSelector(ref);
	const middlewares = routingMiddlewares(desired);
	const needsCrds = mode.kind === "canary" || middlewares.length > 0;
	const crds = needsCrds ? await hasTraefikCrds(ctx) : undefined;
	if (needsCrds && !crds) {
		throw new Error(
			`Traefik CRDs (${TRAEFIK_API}) are not installed in the cluster; install Traefik through Helm (scripts/kind-up.sh on the dev cluster) before using https domains or canary releases`,
		);
	}
	const opts = { certResolver: ctx.cfg.certResolver };

	for (const m of middlewares) await ctx.api.apply("Middleware", m);

	if (mode.kind === "canary") {
		// A held canary also puts the new revision's plain Ingresses in place (they point at the stable Service and
		// lose to the routes below), so promoting only has to drop the canary routes.
		if (mode.syncIngresses) await syncIngresses(ctx, desired, opts);
		const weighted = buildWeightedRouting(desired, mode.percent, opts);
		for (const s of weighted.services) await ctx.api.apply("TraefikService", s);
		for (const r of weighted.routes) await ctx.api.apply("IngressRoute", r);
		// Ingresses stay: the routes below outrank them, so the swap has no routing gap in either direction.
		await deleteExcept(
			ctx,
			"IngressRoute",
			namespace,
			selector,
			new Set(weighted.routes.map((r) => r.metadata.name ?? "")),
		);
		return;
	}

	await syncIngresses(ctx, desired, opts);
	await removeCanaryRouting(ctx, ref);
	await deleteExcept(
		ctx,
		"Middleware",
		namespace,
		selector,
		new Set(middlewares.map((m) => m.metadata.name ?? "")),
	);
}

async function syncIngresses(
	ctx: Ctx,
	desired: DesiredWorkload,
	opts: RoutingOptions,
): Promise<void> {
	const ref = refOf(desired);
	const ingresses = [
		...buildIngresses(desired, objectNames.primary(ref), opts),
		...buildRedirectIngresses(desired, objectNames.primary(ref), opts),
	];
	for (const i of ingresses) await ctx.api.apply("Ingress", i);
	await deleteExcept(
		ctx,
		"Ingress",
		scopeName(ref),
		workloadSelector(ref),
		new Set(ingresses.map((i) => i.metadata?.name ?? "")),
	);
}

/** Drops the canary's routes (IngressRoutes and weighted TraefikServices); the plain Ingresses take over. */
export async function removeCanaryRouting(ctx: Ctx, ref: WorkloadRef): Promise<void> {
	const namespace = scopeName(ref);
	const selector = workloadSelector(ref);
	await deleteExcept(ctx, "IngressRoute", namespace, selector, new Set());
	await deleteExcept(ctx, "TraefikService", namespace, selector, new Set());
}

/** Deletes the canary Services (named after the revision, found by label), except `keep`. */
export async function removeCanaryServices(
	ctx: Ctx,
	ref: WorkloadRef,
	keep?: string,
): Promise<void> {
	await deleteExcept(
		ctx,
		"Service",
		scopeName(ref),
		`${workloadSelector(ref)},${CANARY_LABEL}=true`,
		new Set(keep === undefined ? [] : [keep]),
	);
}

/** Deletes the canary Deployment and its Services. */
export async function removeCanaryObjects(ctx: Ctx, ref: WorkloadRef): Promise<void> {
	await ctx.api.delete("Deployment", objectNames.canary(ref), scopeName(ref));
	await removeCanaryServices(ctx, ref);
}

/**
 * Deletes hashed config objects no Deployment of the workload mounts any more. Unlike `pruneSuperseded` it needs no
 * desired workload: what is still referenced is read from the Deployments that remain.
 */
export async function pruneUnreferencedConfig(ctx: Ctx, ref: WorkloadRef): Promise<void> {
	const namespace = scopeName(ref);
	const volumes = (
		await ctx.api.list("Deployment", { namespace, labelSelector: workloadSelector(ref) })
	).flatMap((d) => d.spec?.template.spec?.volumes ?? []);
	const selector = `${workloadSelector(ref)},${OBJECT_KIND_LABEL}=${OBJECT_KINDS.config}`;
	const mounted = (pick: (v: (typeof volumes)[number]) => string | undefined) =>
		new Set(volumes.flatMap((v) => pick(v) ?? []));
	await deleteExcept(
		ctx,
		"ConfigMap",
		namespace,
		selector,
		mounted((v) => v.configMap?.name),
	);
	await deleteExcept(
		ctx,
		"Secret",
		namespace,
		selector,
		mounted((v) => v.secret?.secretName),
	);
}
