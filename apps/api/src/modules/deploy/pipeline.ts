import type { Keyring } from "@wcws/crypto";
import {
	appendAudit,
	type Database,
	deployment,
	environment,
	node,
	service,
	serviceRevision,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	type AgentEvent,
	type AgentHub,
	AppError,
	type CanaryState,
	DEFAULT_RELEASE_TIMEOUT_SEC,
	type DesiredWorkload,
	DesiredWorkloadSchema,
	evaluateServiceSpecPolicy,
	evaluateWorkloadPolicy,
	hasErrors,
	initialCanaryState,
	isLocalImage,
	kubernetesUnsupportedViolations,
	LOCAL_IMAGE_PREFIX,
	newId,
	type Op,
	type RegistryAuth,
	ReleaseResultSchema,
	ScanResultSchema,
	type ServiceSpec,
	ServiceSpecSchema,
	type Violation,
	WorkloadStatusSchema,
} from "@wcws/shared";
import { and, desc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { ZodError, z } from "zod";
import type { Config } from "../../config";
import { replicasForNextDeploy, resetAfterDeploy } from "../autoscale/deploy-hooks";
import { resolveDatabaseLinks } from "../database/service";
import { createRecordsForService } from "../dnsProvider";
import { resolveGitToken } from "../gitProvider/service";
import { markScanStale } from "../imageScan";
import { recheckAfterDeploy } from "../imageUpdate";
import { ensureNodeDnsProviders } from "../node/service";
import { evaluateEnvironmentRules } from "../service/service";
import {
	getOrgPolicy,
	type OrgPolicy,
	toPolicyContext,
	toPublishPolicy,
	toResourcePolicy,
} from "../settings/service";
import { createUploadGrant, revokeDeploymentGrants } from "../upload/service";
import { CancelledError, ShutdownError } from "./abort";
import { type CanaryOptions, persistCanaryState, runCanaryLoop } from "./canary";
import { loadServiceContext, type ServiceContext, workloadRef } from "./context";
import {
	registryAuthForHost,
	resolveBuildArgSecrets,
	resolveImagePullAuth,
	resolveSecrets,
} from "./credentials";
import { type RoutingDelivery, resolveRoutingDelivery } from "./delivery";
import { DeploymentLog } from "./log";
import { adoptMovedPlacement, auditMoveOutcome } from "./placement";
import { advance, type Claimed, type DeploymentRow, finish } from "./queue";
import { MOVE_TRIGGER, REUSE_TRIGGERS, reportsRollback } from "./state";

const log = getLogger("deploy.pipeline");

export type PipelineDeps = {
	db: Database;
	keyring: Keyring;
	hub: () => AgentHub;
	/** Where uploaded sources are stored, for build grants. */
	config: Config;
	/** The clock, statistics source and pacing of the stepped canary decision loop. */
	canary: CanaryOptions;
};

type Outcome = {
	/** `interrupted`: a stepped canary was left running because the control plane stopped; the next start resumes it. */
	status: "succeeded" | "failed" | "rolled_back" | "cancelled" | "interrupted";
	error: string | null;
};

const BUILD_TIMEOUT_SEC = 900;
const NODE_SLACK_MS = 2 * 60_000;
const SCAN_TIMEOUT_MS = 10 * 60_000;
const APPLY_TIMEOUT_MS = 20 * 60_000;
const REMOVE_TIMEOUT_MS = 2 * 60_000;
/** Time the node may spend pulling the image before the release command starts; the command's own timeout comes on top. */
const RELEASE_PULL_ALLOWANCE_MS = 25 * 60_000;

const BuildResultSchema = z.object({ imageRef: z.string().min(1), digest: z.string().min(1) });

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Race a promise against the cancellation signal, so cancel works even when a hub ignores `signal`. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	const aborted = Promise.withResolvers<never>();
	const onAbort = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([promise, aborted.promise]).finally(() =>
		signal.removeEventListener("abort", onAbort),
	);
}

type Env = {
	deps: PipelineDeps;
	claimed: Claimed;
	row: DeploymentRow;
	spec: ServiceSpec;
	ctx: ServiceContext;
	policy: OrgPolicy;
	dlog: DeploymentLog;
	signal: AbortSignal;
	/** Stage recorded last by `enter`, so re-entering the claimed stage does not repeat the event. */
	stage: { current: string };
	/** Set once the first call that puts the workload on the target node is made (a failed move cleans it up). */
	track: { applying: boolean; replicas: number | null };
};

class StageFailure extends Error {
	constructor(
		readonly outcome: Outcome,
		message: string,
	) {
		super(message);
		this.name = "StageFailure";
	}
}

const fail = (message: string): StageFailure =>
	new StageFailure({ status: "failed", error: message }, message);

async function enter(env: Env, stage: Parameters<typeof advance>[2]): Promise<void> {
	if (env.signal.aborted) throw env.signal.reason;
	if (env.stage.current === stage) return;
	const ok = await advance(env.deps.db, env.row, stage);
	if (!ok) throw new CancelledError();
	env.stage.current = stage;
	env.dlog.system(`Stage: ${stage}`);
}

function callNode(
	env: Env,
	nodeId: string,
	op: Op,
	opts: { timeoutMs: number; onEvent?: (event: AgentEvent) => void },
): Promise<unknown> {
	env.signal.throwIfAborted();
	return untilAborted(env.deps.hub().call(nodeId, op, { ...opts, signal: env.signal }), env.signal);
}

/** An online node of the organization with the capability; `preferred` ids are tried first. */
async function pickNode(
	env: Env,
	capability: "build" | "scan",
	preferred: readonly (string | undefined)[],
): Promise<typeof node.$inferSelect | null> {
	const nodes = await env.deps.db
		.select()
		.from(node)
		.where(eq(node.organizationId, env.row.organizationId));
	const usable = nodes
		.filter((n) => n.status !== "revoked" && n.capabilities.includes(capability))
		.filter((n) => env.deps.hub().isOnline(n.id))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const id of preferred) {
		const hit = usable.find((n) => n.id === id);
		if (hit) return hit;
	}
	return usable[0] ?? null;
}

async function environmentViolations(env: Env): Promise<Violation[]> {
	const environmentRow = (
		await env.deps.db
			.select()
			.from(environment)
			.where(
				and(
					eq(environment.id, env.ctx.svc.environmentId),
					eq(environment.organizationId, env.row.organizationId),
				),
			)
			.limit(1)
	)[0];
	if (!environmentRow) throw fail("The environment of this service does not exist anymore.");
	return evaluateEnvironmentRules(env.deps.db, environmentRow, env.spec, {
		excludeServiceId: env.row.serviceId,
		reservedHosts: env.deps.config.reservedHosts,
		singleServer: env.deps.config.singleServer,
	});
}

async function checkPolicy(env: Env, image: string | null, where: string): Promise<void> {
	const {
		source: _s,
		nodeId: _n,
		secretEnv: _e,
		databaseLinks: _l,
		database: _d,
		...rest
	} = env.spec;
	const violations = image
		? evaluateWorkloadPolicy({ image, spec: rest }, toPolicyContext(env.policy))
		: [
				...evaluateServiceSpecPolicy(env.spec, toPolicyContext(env.policy)),
				...(await environmentViolations(env)),
			];
	await refuseOnErrors(env, violations, where);
}

/** A Kubernetes node cannot honour the Docker-only fields; refuse before any call to it instead of ignoring them. */
async function checkNodeSupport(env: Env, runtime: string): Promise<void> {
	if (runtime !== "kubernetes") return;
	await refuseOnErrors(env, kubernetesUnsupportedViolations(env.spec), "for this node");
}

/** Warnings go to the deployment log; any error is audited and ends the deployment before a node is called. */
async function refuseOnErrors(env: Env, violations: Violation[], where: string): Promise<void> {
	for (const v of violations.filter((x) => x.severity === "warn")) {
		env.dlog.line("stderr", `Policy warning (${v.code}) at ${v.path}: ${v.message}`);
	}
	if (!hasErrors(violations)) return;
	const blocking = violations.filter((v) => v.severity === "error");
	env.dlog.line("stderr", `Policy check failed ${where}:`);
	for (const v of blocking) env.dlog.line("stderr", `  ${v.code} at ${v.path}: ${v.message}`);
	try {
		await appendAudit(env.deps.db, {
			organizationId: env.row.organizationId,
			actorType: "system",
			action: "policy.violation",
			resourceType: "service",
			resourceId: env.row.serviceId,
			resourceName: env.ctx.svc.name,
			metadata: {
				attempted: "deploy",
				deploymentId: env.row.id,
				codes: blocking.map((v) => v.code),
			},
		});
	} catch (err) {
		log.error({ err }, "could not audit the policy violation");
	}
	throw new StageFailure(
		{
			status: "failed",
			error: `Policy violation: ${blocking.map((v) => `${v.path}: ${v.message}`).join(" ")}`,
		},
		"policy",
	);
}

async function buildImage(env: Env): Promise<{ image: string; builderId: string }> {
	const { spec, row, deps, dlog, policy, ctx } = env;
	if (spec.source.type === "image") throw fail("Only git and uploaded sources are built.");
	const source = spec.source;
	const builder = await pickNode(env, "build", [spec.nodeId]);
	if (!builder) {
		throw fail(
			"No online node with the build capability is available. Connect a node whose agent can build images.",
		);
	}
	const buildId = newId("bld");
	const tag = `r${env.claimed.plan.revisionNumber}-${row.id.slice(-8)}`;
	// The node that builds is the node that runs the service, on Docker: the image stays in that node's
	// engine and no registry is involved. Any other case goes through the organization's build registry.
	const local = builder.id === spec.nodeId && builder.runtime === "docker";
	const name = `${ctx.orgSlug}/${ctx.projectSlug}-${ctx.environmentSlug}-${ctx.svc.name}`;
	const imageRef = local
		? `${LOCAL_IMAGE_PREFIX}${name}:${tag}`
		: `${policy.buildRegistry}/${name}:${tag}`;
	const pushAuth = local
		? undefined
		: await registryAuthForHost(deps.db, deps.keyring, row.organizationId, policy.buildRegistry);
	if (pushAuth) dlog.redact([pushAuth.password]);
	const buildSecrets = await resolveBuildArgSecrets(
		deps.db,
		deps.keyring,
		row.organizationId,
		ctx.svc.environmentId,
		spec,
	);
	// Whatever their length: a build secret is known to be a secret, so even a short one never reaches a log.
	dlog.redact(Object.values(buildSecrets), { anyLength: true });
	if (row.noCache) dlog.system("Building without the layer cache.");
	if (local) {
		dlog.system(
			`Building the image on node ${builder.name} and running it from there. It is not pushed.`,
		);
	}
	let origin: Pick<Extract<Op, { kind: "build.run" }>, "repoUrl" | "ref" | "gitToken" | "upload">;
	let revokeGrants = (): Promise<void> => Promise.resolve();
	if (source.type === "upload") {
		// The grant is bound to this node and this deployment, expires in minutes and ends with the build.
		const upload = await createUploadGrant(deps.db, deps.config, {
			organizationId: row.organizationId,
			uploadId: source.uploadId,
			nodeId: builder.id,
			deploymentId: row.id,
		}).catch((e: unknown) => {
			throw fail(e instanceof AppError ? e.message : "The uploaded source could not be prepared.");
		});
		dlog.redact([upload.grantId]);
		origin = { upload };
		revokeGrants = () =>
			revokeDeploymentGrants(deps.db, row.organizationId, row.id).catch((err: unknown) =>
				log.error({ err }, "could not revoke the upload grants of a build"),
			);
		dlog.system(
			`Building the uploaded archive on node ${builder.name} (${source.build.type}, ${upload.format}, ${upload.sizeBytes} bytes).`,
		);
	} else {
		const gitToken = source.gitProviderId
			? (
					await resolveGitToken(
						deps.db,
						deps.keyring,
						source.gitProviderId,
						row.organizationId,
						source.repoUrl,
					)
				).token
			: undefined;
		if (gitToken) dlog.redact([gitToken]);
		const ref = row.commitSha ?? source.ref;
		origin = { repoUrl: source.repoUrl, ref, ...(gitToken ? { gitToken } : {}) };
		dlog.system(
			`Building ${source.repoUrl} at ${ref} on node ${builder.name} (${source.build.type}).`,
		);
	}
	const raw = await callNode(
		env,
		builder.id,
		{
			kind: "build.run",
			buildId,
			...origin,
			rootDir: source.rootDir,
			build: source.build,
			imageRef,
			...(pushAuth ? { pushAuth } : {}),
			...(local ? { localOnly: true } : {}),
			...(row.noCache ? { noCache: true } : {}),
			...(Object.keys(buildSecrets).length > 0 ? { secretArgs: buildSecrets } : {}),
			timeoutSec: BUILD_TIMEOUT_SEC,
		},
		{
			timeoutMs: BUILD_TIMEOUT_SEC * 1000 + NODE_SLACK_MS,
			onEvent: (event) => {
				if (event.event !== "build.log" || event.buildId !== buildId) return;
				dlog.line("stdout", event.line);
				if (/^pushing\b/i.test(event.line)) {
					advance(deps.db, row, "pushing").catch((err: unknown) =>
						log.error({ err }, "could not record the pushing stage"),
					);
				}
			},
		},
	).finally(revokeGrants);
	const built = BuildResultSchema.safeParse(raw);
	if (!built.success) throw fail("The node returned an unreadable build result.");
	if (local) {
		if (built.data.imageRef !== imageRef) {
			throw fail("The node returned an image that is not the requested image.");
		}
	} else {
		const expectedRepo = imageRef.replace(/:[^:/]+$/, "");
		if (
			!new RegExp(`^${escapeRegExp(expectedRepo)}@sha256:[0-9a-f]{64}$`).test(built.data.imageRef)
		) {
			throw fail(
				"The node returned an image that is not the requested repository at a sha256 digest.",
			);
		}
	}
	dlog.system(`Built ${built.data.imageRef}.`);
	await deps.db
		.update(deployment)
		.set({ image: built.data.imageRef })
		.where(and(eq(deployment.id, row.id), eq(deployment.organizationId, row.organizationId)));
	return { image: built.data.imageRef, builderId: builder.id };
}

async function pullAuthFor(env: Env, image: string): Promise<RegistryAuth | undefined> {
	const { deps, row, spec } = env;
	const auth = await resolveImagePullAuth(
		deps.db,
		deps.keyring,
		row.organizationId,
		spec.source.type === "image" ? spec.source.registryId : undefined,
		image,
	);
	if (auth) env.dlog.redact([auth.password]);
	return auth;
}

async function scanImage(env: Env, image: string, buildNodeId: string | undefined): Promise<void> {
	const local = isLocalImage(image);
	// An image built on a node is only in that node's engine, so only that node can scan it.
	const scanner = await pickNode(
		env,
		"scan",
		local ? [env.spec.nodeId] : [buildNodeId, env.spec.nodeId],
	);
	if (!scanner || (local && scanner.id !== env.spec.nodeId)) {
		throw fail(
			local
				? "Image scanning is enabled but the node that runs this service cannot scan. Use a node with the scan capability or turn scanning off in the settings."
				: "Image scanning is enabled but no online node has the scan capability. Connect one or turn scanning off in the settings.",
		);
	}
	const pullAuth = await pullAuthFor(env, image);
	env.dlog.system(`Scanning ${image} on node ${scanner.name}.`);
	const raw = await callNode(
		env,
		scanner.id,
		{ kind: "image.scan", image, ...(pullAuth ? { pullAuth } : {}) },
		{ timeoutMs: SCAN_TIMEOUT_MS },
	);
	const parsed = ScanResultSchema.safeParse(raw);
	if (!parsed.success) throw fail("The node returned an unreadable scan result.");
	const r = parsed.data;
	env.dlog.system(
		`Scan result: ${r.critical} critical, ${r.high} high, ${r.medium} medium, ${r.low} low.`,
	);
	for (const v of r.top.slice(0, 10)) {
		env.dlog.line(
			"stdout",
			`  ${v.severity} ${v.id} in ${v.pkg}${v.fixedVersion ? ` (fixed in ${v.fixedVersion})` : ""}`,
		);
	}
	if (r.critical > 0 && env.policy.blockCriticalVulnerabilities) {
		throw fail(
			`The image has ${r.critical} critical ${r.critical === 1 ? "vulnerability" : "vulnerabilities"} and the organization blocks them.`,
		);
	}
}

/** What a node receives for this revision: the image, the spec without the control plane only fields, resolved secrets. */
async function desiredWorkload(
	env: Env,
	image: string,
	secrets: Record<string, string>,
	delivery: RoutingDelivery,
): Promise<{ workload: DesiredWorkload; replicas: number }> {
	const { deps, row, spec, ctx } = env;
	const {
		source: _s,
		nodeId: _n,
		secretEnv: _e,
		databaseLinks: _l,
		database: _d,
		basicAuth: _b,
		releaseCommand: _rc,
		releaseTimeoutSec: _rt,
		...rest
	} = spec;
	// An autoscaled service starts from the count the autoscaler reached, not from the spec's initial count.
	const replicas = await replicasForNextDeploy(deps.db, ctx.svc.id, spec, env.policy.maxReplicas);
	const pullAuth = await pullAuthFor(env, image);
	const workload = DesiredWorkloadSchema.parse({
		workloadId: ctx.svc.id,
		revisionId: row.revisionId,
		orgSlug: ctx.orgSlug,
		projectSlug: ctx.projectSlug,
		environmentSlug: ctx.environmentSlug,
		name: ctx.svc.name,
		image,
		...(pullAuth ? { pullAuth } : {}),
		spec: { ...rest, replicas, configMounts: delivery.configMounts },
		secrets,
		podSecurityEnforce: spec.security.profile,
		...(delivery.basicAuth ? { basicAuth: delivery.basicAuth } : {}),
		certificates: delivery.certificates,
		dnsResolvers: delivery.dnsResolvers,
		publishPolicy: toPublishPolicy(env.policy),
		resourcePolicy: toResourcePolicy(env.policy),
		allowExtraNetworks: env.policy.allowExtraNetworks,
	});
	return { workload, replicas };
}

/**
 * A release command runs when a revision is put on its node for a deployment of its own. A rollback and a restart put
 * back an image whose release command already ran, so they never run it again, and a move only changes the node the
 * same image runs on. Every other deployment of the same revision runs it again: the command is expected to be safe
 * to repeat, as a migration is.
 */
function runsReleaseCommand(env: Env): boolean {
	if (env.spec.releaseCommand === undefined) return false;
	return !REUSE_TRIGGERS.includes(env.row.trigger) && env.row.trigger !== MOVE_TRIGGER;
}

/**
 * Runs the release command on the target node, in a container made from the new image, while the previous revision
 * keeps serving: nothing was applied yet. Anything but exit code 0 (a timeout, a node that cannot run it) fails the
 * deployment before the apply call, so no traffic ever moves.
 */
async function runReleaseCommand(
	env: Env,
	image: string,
	secrets: Record<string, string>,
	delivery: RoutingDelivery,
): Promise<void> {
	const { spec, dlog } = env;
	const command = spec.releaseCommand;
	if (command === undefined) return;
	const timeoutSec = spec.releaseTimeoutSec ?? DEFAULT_RELEASE_TIMEOUT_SEC;
	const { workload } = await desiredWorkload(env, image, secrets, delivery);
	const releaseId = newId("rel");
	dlog.system(
		`Running the release command (at most ${timeoutSec}s). The previous revision keeps serving until it succeeds.`,
	);
	dlog.line("system", `$ ${command.join(" ")}`);
	const raw = await callNode(
		env,
		spec.nodeId,
		{ kind: "workload.release", releaseId, workload, command, timeoutSec },
		{
			timeoutMs: timeoutSec * 1000 + RELEASE_PULL_ALLOWANCE_MS + NODE_SLACK_MS,
			onEvent: (event) => {
				if (event.event === "release.log" && event.releaseId === releaseId) {
					dlog.line("stdout", event.line);
				}
			},
		},
	);
	const result = ReleaseResultSchema.safeParse(raw);
	if (!result.success) throw fail("The node returned an unreadable release result.");
	const { exitCode, timedOut, durationMs } = result.data;
	const kept = "The new revision was not started and the previous revision keeps serving.";
	if (timedOut) {
		throw fail(`The release command did not finish within ${timeoutSec}s and was stopped. ${kept}`);
	}
	if (exitCode !== 0) {
		throw fail(`The release command failed with exit code ${exitCode}. ${kept}`);
	}
	dlog.system(`The release command finished in ${(durationMs / 1000).toFixed(1)}s.`);
}

async function applyWorkload(
	env: Env,
	image: string,
	secrets: Record<string, string>,
	delivery: RoutingDelivery,
): Promise<Outcome> {
	const { deps, row, spec, dlog } = env;
	const { workload, replicas } = await desiredWorkload(env, image, secrets, delivery);
	env.track.replicas = replicas;
	dlog.system(`Applying ${image} (${spec.strategy.type}, ${replicas} replicas).`);
	const seen = new Set<string>();
	try {
		const data = await callNode(
			env,
			spec.nodeId,
			{ kind: "workload.apply", workload },
			{
				timeoutMs: APPLY_TIMEOUT_MS,
				onEvent: (event) => {
					if (event.event !== "workload.status") return;
					const s = event.status;
					const key = `${s.phase}|${s.message ?? ""}`;
					if (s.message && !seen.has(key)) {
						seen.add(key);
						dlog.line("stdout", `[${s.phase}] ${s.message}`);
					}
					if (s.phase === "running" || s.phase === "degraded") {
						advance(deps.db, row, "healthcheck").catch((err: unknown) =>
							log.error({ err }, "could not record the healthcheck stage"),
						);
					}
				},
			},
		);
		// The runtime already waited for health; this just makes the final stage visible.
		await advance(deps.db, row, "healthcheck");
		const status = WorkloadStatusSchema.safeParse(data);
		if (status.success && status.data.phase === "failed") {
			return {
				status: "failed",
				error: status.data.message ?? "The node reported the workload as failed.",
			};
		}
		if (status.success) {
			dlog.system(
				`Healthy: ${status.data.readyReplicas}/${status.data.desiredReplicas} replicas ready.`,
			);
		}
		const slo = spec.strategy.slo;
		if (status.success && status.data.canary && slo) {
			dlog.system(
				`The canary is healthy next to the stable revision and receives no traffic yet. Steps: ${slo.steps.join("%, ")}%, each observed for ${slo.observeSec}s.`,
			);
			return runCanaryStage(env, initialCanaryState(slo, row.revisionId));
		}
		return { status: "succeeded", error: null };
	} catch (err) {
		if (env.signal.aborted) throw err;
		const message = err instanceof AppError ? err.message : scrubString(String(err));
		if (err instanceof AppError && err.code === "RUNTIME_ERROR" && reportsRollback(message)) {
			dlog.line("stderr", message);
			dlog.system("The node rolled the rollout back; the previous revision is still serving.");
			return { status: "rolled_back", error: message };
		}
		throw err;
	}
}

/** After a node change, the old node still runs the previous workload: remove it once the new one is healthy. */
async function removeFromOldNode(env: Env, knownOldNode: string | null = null): Promise<void> {
	const { deps, row, ctx, spec } = env;
	const previous = knownOldNode
		? undefined
		: (
				await deps.db
					.select({ nodeId: deployment.nodeId })
					.from(deployment)
					.where(
						and(
							eq(deployment.serviceId, row.serviceId),
							eq(deployment.status, "succeeded"),
							ne(deployment.id, row.id),
							isNotNull(deployment.nodeId),
						),
					)
					.orderBy(desc(deployment.finishedAt))
					.limit(1)
			)[0];
	const oldNode = knownOldNode ?? previous?.nodeId;
	if (!oldNode || oldNode === spec.nodeId) return;
	if (!deps.hub().isOnline(oldNode)) {
		if (knownOldNode) {
			env.dlog.line(
				"stderr",
				"The former node is offline, so its copy of the workload was not removed. It keeps running there until the node is reachable again and the workload is removed; its volumes are kept.",
			);
		}
		return;
	}
	try {
		await callNode(
			env,
			oldNode,
			{ kind: "workload.remove", ref: workloadRef(ctx), purgeVolumes: false },
			{ timeoutMs: REMOVE_TIMEOUT_MS },
		);
		env.dlog.system("Removed the previous workload from its former node.");
	} catch (err) {
		if (env.signal.aborted) throw err;
		env.dlog.line(
			"stderr",
			`Could not remove the workload from its former node: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

async function execute(env: Env): Promise<Outcome> {
	const { deps, row, claimed, spec, ctx, dlog } = env;
	const { plan } = claimed;
	dlog.system(
		`Deployment ${row.id} started for ${ctx.svc.name}, revision ${plan.revisionNumber} (${row.trigger}).`,
	);

	dlog.system(`Stage: ${plan.firstStage}`);

	// Everything that can be refused is refused before the first call to a node.
	await checkPolicy(env, null, "for this revision");
	const resolved = await resolveSecrets(
		deps.db,
		deps.keyring,
		row.organizationId,
		ctx.svc.environmentId,
		spec,
	);
	const linked = await resolveDatabaseLinks(
		deps.db,
		deps.keyring,
		row.organizationId,
		ctx.svc.environmentId,
		spec.databaseLinks,
	);
	const secrets = { ...resolved, ...linked.env };
	dlog.redact(Object.values(resolved));
	dlog.redact(linked.sensitive);
	const delivery = await resolveRoutingDelivery(
		deps.db,
		deps.keyring,
		row.organizationId,
		ctx.svc.environmentId,
		spec,
		new Date(),
	);
	dlog.redact(delivery.sensitive);
	const target = (
		await deps.db
			.select()
			.from(node)
			.where(and(eq(node.id, spec.nodeId), eq(node.organizationId, row.organizationId)))
			.limit(1)
	)[0];
	if (!target) throw fail("The target node of this revision does not exist anymore.");
	if (target.status === "revoked") throw fail(`Node ${target.name} is revoked.`);
	await checkNodeSupport(env, target.runtime);
	if (!deps.hub().isOnline(target.id)) {
		throw fail(`Node ${target.name} is offline. Start its agent and deploy again.`);
	}
	await deps.db
		.update(deployment)
		.set({ nodeId: target.id })
		.where(and(eq(deployment.id, row.id), eq(deployment.organizationId, row.organizationId)));

	let image: string;
	let builderId: string | undefined;
	if (plan.build) {
		const built = await buildImage(env);
		image = built.image;
		builderId = built.builderId;
		await checkPolicy(env, image, "for the built image");
	} else if (plan.reuseImage) {
		image = plan.reuseImage;
		dlog.system(`Reusing image ${image} from an earlier deployment of this revision.`);
		await checkPolicy(env, image, "for the reused image");
	} else if (spec.source.type === "image") {
		image = spec.source.image;
	} else {
		throw fail("There is no image to deploy for this revision.");
	}

	if (plan.scan) {
		await enter(env, "scanning");
		await scanImage(env, image, builderId);
	}

	await enter(env, "deploying");
	await deps.db
		.update(deployment)
		.set({ image })
		.where(and(eq(deployment.id, row.id), eq(deployment.organizationId, row.organizationId)));
	for (const note of await createRecordsForService(
		{ db: deps.db, keyring: deps.keyring, organizationId: row.organizationId },
		{ nodeId: target.id, spec },
		async (created) => {
			await appendAudit(deps.db, {
				organizationId: row.organizationId,
				actorType: row.triggeredBy ? "user" : "system",
				actorId: row.triggeredBy,
				action: "service.fix_dns",
				resourceType: "service",
				resourceId: row.serviceId,
				resourceName: ctx.svc.name,
				metadata: {
					host: created.host,
					automatic: true,
					deploymentId: row.id,
					provider: created.providerName,
					before: created.before,
					after: created.after,
				},
			});
		},
	)) {
		dlog.system(
			note.outcome === "created"
				? `DNS: ${note.message}`
				: `DNS record for ${note.host} was not set: ${note.message} The deployment goes on.`,
		);
	}
	if (delivery.dnsResolvers.length > 0) {
		dlog.system(
			"Making sure the node's edge proxy has the DNS providers for this service's domains.",
		);
		await ensureNodeDnsProviders(
			deps,
			deps.hub(),
			{ id: target.id, organizationId: row.organizationId },
			delivery.dnsResolvers.map((r) => r.providerId),
		);
	}
	if (runsReleaseCommand(env)) await runReleaseCommand(env, image, secrets, delivery);
	env.track.applying = true;
	const outcome = await applyWorkload(env, image, secrets, delivery);
	if (outcome.status !== "succeeded") return outcome;

	// A move switches placement only now that the target is healthy; the old workload is removed after.
	let formerNodeId: string | null = null;
	if (row.trigger === MOVE_TRIGGER) {
		const adopted = await adoptMovedPlacement(deps.db, row);
		if (!adopted) {
			throw fail(
				"The service was edited while it was moving, so the move was not applied. The previous workload keeps serving.",
			);
		}
		formerNodeId = adopted.formerNodeId;
		dlog.system(`Placement switched to node ${target.name}.`);
	}

	await completeSuccess(env, image, formerNodeId);
	return outcome;
}

/** What a deployment that ended with its revision serving records: the pinned image, the running state, the old node. */
async function completeSuccess(
	env: Env,
	image: string,
	formerNodeId: string | null,
): Promise<void> {
	const { deps, row } = env;
	await deps.db
		.update(serviceRevision)
		.set({ image })
		.where(and(eq(serviceRevision.id, row.revisionId), isNull(serviceRevision.image)));
	await deps.db
		.update(service)
		.set({ desiredState: "running" })
		.where(and(eq(service.id, row.serviceId), eq(service.organizationId, row.organizationId)));
	try {
		await resetAfterDeploy(deps.db, {
			serviceId: row.serviceId,
			organizationId: row.organizationId,
			spec: env.spec,
			applied: env.track.replicas ?? env.spec.replicas,
		});
	} catch (err) {
		// The revision already serves; only the autoscaler's memory of it is stale, and its next tick corrects that.
		log.error(
			{ err, serviceId: row.serviceId },
			"could not reset the autoscale state after a deploy",
		);
	}
	try {
		await markScanStale(deps.db, row.serviceId);
	} catch (err) {
		// The revision already serves; the old scan just keeps looking current until someone scans again.
		log.error(
			{ err, serviceId: row.serviceId },
			"could not mark the image scan out of date after a deploy",
		);
	}
	// Not awaited: asking the registry must never hold up a deployment that already serves.
	void recheckAfterDeploy(deps, row.serviceId).catch((err: unknown) =>
		log.warn({ err, serviceId: row.serviceId }, "could not recheck the image after a deploy"),
	);
	await removeFromOldNode(env, formerNodeId);
}

/** Runs the decision loop of a held canary and maps how it ended onto a deployment outcome. */
async function runCanaryStage(env: Env, state: CanaryState): Promise<Outcome> {
	const { deps, row, ctx, spec, dlog, signal } = env;
	await persistCanaryState(deps.db, row, state);
	const result = await runCanaryLoop({
		db: deps.db,
		hub: deps.hub(),
		options: deps.canary,
		row,
		serviceName: ctx.svc.name,
		nodeId: spec.nodeId,
		ref: workloadRef(ctx),
		state,
		signal,
		dlog,
	});
	switch (result.outcome) {
		case "promoted":
			return { status: "succeeded", error: null };
		case "rolled_back":
			return { status: "rolled_back", error: result.reason };
		case "cancelled":
			throw new CancelledError();
		case "interrupted":
			return { status: "interrupted", error: null };
		case "failed":
			return { status: "failed", error: result.reason };
	}
}

/** Waits for the node to be reachable again after a restart, up to `waitMs`. */
async function waitForNode(env: Env, nodeId: string, waitMs: number): Promise<boolean> {
	const deadline = env.deps.canary.clock.now() + waitMs;
	while (!env.deps.hub().isOnline(nodeId)) {
		if (env.deps.canary.clock.now() >= deadline) return false;
		await env.deps.canary.clock.sleep(2_000, env.signal);
		if (env.signal.aborted) throw env.signal.reason;
	}
	return true;
}

/** Continues a stepped canary after a control plane restart, from the state it stored. */
async function executeResume(env: Env, state: CanaryState): Promise<Outcome> {
	const { deps, row, ctx, spec, dlog } = env;
	dlog.system(
		`The control plane restarted. Resuming the canary rollout of ${ctx.svc.name} at ${state.weight}% (step ${Math.min(state.stepIndex + 1, state.slo.steps.length)} of ${state.slo.steps.length}).`,
	);
	if (!(await waitForNode(env, spec.nodeId, deps.canary.resumeNodeWaitMs))) {
		return {
			status: "failed",
			error: `The control plane restarted and the node did not reconnect within ${Math.round(deps.canary.resumeNodeWaitMs / 1000)}s, so the canary rollout could not be continued. The canary may still receive ${state.weight}% of the traffic: deploy again to replace it.`,
		};
	}
	const outcome = await runCanaryStage(env, state);
	if (outcome.status !== "succeeded") return outcome;
	await completeSuccess(env, row.image ?? "", null);
	return outcome;
}

function classify(err: unknown, signal: AbortSignal): Outcome {
	if (err instanceof StageFailure) return err.outcome;
	const reason: unknown = signal.aborted ? signal.reason : err;
	if (reason instanceof ShutdownError) return { status: "failed", error: reason.message };
	if (reason instanceof CancelledError || err instanceof CancelledError) {
		return { status: "cancelled", error: null };
	}
	if (err instanceof AppError) return { status: "failed", error: scrubString(err.message) };
	if (err instanceof ZodError) {
		return {
			status: "failed",
			error: `The workload definition is invalid: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
		};
	}
	log.error({ err }, "deployment crashed");
	return { status: "failed", error: "Internal error while deploying. See the server logs." };
}

/** The target of a failed move may hold a half-started copy: take it off (volumes are kept) and audit the outcome. */
async function closeMove(
	deps: PipelineDeps,
	row: DeploymentRow,
	input: {
		ctx: ServiceContext | undefined;
		toNodeId: string;
		revision: number;
		fromNodeId: string | null;
		outcome: Outcome;
		applying: boolean;
		dlog: DeploymentLog;
	},
): Promise<void> {
	const { ctx, toNodeId, outcome, dlog } = input;
	if (ctx && outcome.status !== "succeeded" && input.applying && deps.hub().isOnline(toNodeId)) {
		try {
			await deps
				.hub()
				.call(
					toNodeId,
					{ kind: "workload.remove", ref: workloadRef(ctx), purgeVolumes: false },
					{ timeoutMs: REMOVE_TIMEOUT_MS },
				);
			dlog.system(
				"Removed the unfinished copy from the target node. The previous workload keeps serving.",
			);
		} catch (err) {
			dlog.line(
				"stderr",
				`Could not remove the unfinished copy from the target node: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	try {
		await auditMoveOutcome(deps.db, row, {
			serviceName: ctx?.svc.name ?? row.serviceId,
			fromNodeId: input.fromNodeId,
			toNodeId,
			revision: input.revision,
			outcome: outcome.status === "interrupted" ? "failed" : outcome.status,
			error: outcome.error ? scrubString(outcome.error) : null,
		});
	} catch (err) {
		log.error({ err }, "could not audit the move outcome");
	}
}

/**
 * Execute one claimed deployment to a terminal state. Never throws: every outcome is recorded. `resume` is the stored
 * state of a stepped canary a restarted control plane takes over: nothing is built or applied again, the decision
 * loop just continues.
 */
export async function runDeployment(
	deps: PipelineDeps,
	claimed: Claimed,
	signal: AbortSignal,
	resume?: CanaryState,
): Promise<void> {
	const { row, plan } = claimed;
	const dlog = new DeploymentLog(deps.db, row.organizationId, row.id);
	const started = Date.now();
	const track = { applying: false, replicas: null as number | null };
	let ctx: ServiceContext | undefined;
	let outcome: Outcome;
	try {
		ctx = await loadServiceContext(deps.db, row.serviceId);
		const policy = await getOrgPolicy(deps.db, row.organizationId);
		const env: Env = {
			deps,
			claimed,
			row,
			// Stored revisions can predate newer spec fields; parsing fills their defaults.
			spec: ServiceSpecSchema.parse(plan.spec),
			ctx,
			policy,
			dlog,
			signal,
			stage: { current: plan.firstStage },
			track,
		};
		outcome = resume ? await executeResume(env, resume) : await execute(env);
	} catch (err) {
		outcome = classify(err, signal);
		if (outcome.status === "failed" && outcome.error) dlog.line("stderr", outcome.error);
	}
	if (outcome.status === "interrupted") {
		// A stepped canary keeps running on its node and its state is stored: the next start resumes the rollout.
		dlog.system(
			"The control plane stopped. The canary rollout continues from its stored state when it starts again.",
		);
		await dlog.flush();
		return;
	}
	if (row.trigger === MOVE_TRIGGER) {
		await closeMove(deps, row, {
			ctx,
			toNodeId: plan.spec.nodeId,
			revision: plan.revisionNumber,
			fromNodeId: ctx ? (ctx.svc.nodeId ?? ctx.svc.spec.nodeId) : null,
			outcome,
			applying: track.applying,
			dlog,
		});
	}
	const seconds = ((Date.now() - started) / 1000).toFixed(1);
	const lines: Record<Exclude<Outcome["status"], "interrupted">, string> = {
		succeeded: `Deployment succeeded in ${seconds}s.`,
		failed: `Deployment failed after ${seconds}s.`,
		rolled_back: `Deployment rolled back after ${seconds}s; the previous revision keeps serving.`,
		cancelled: `Deployment cancelled after ${seconds}s. A step already running on a node may still complete there.`,
	};
	dlog.system(lines[outcome.status]);
	await dlog.flush();
	const error = outcome.error ? scrubString(outcome.error) : null;
	if (!(await finish(deps.db, row, outcome.status, error))) {
		log.debug({ deploymentId: row.id }, "deployment was already finished by someone else");
	}
}
