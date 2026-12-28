import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
	appendAudit,
	type Database,
	databaseImport,
	deployment,
	instanceSetting,
	node,
	organization,
	service,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	agentTargetFor,
	compareVersions,
	DEPLOYMENT_TERMINAL,
	isAppError,
	RELEASE_ARTIFACT_MAX_BYTES,
	type ReleaseArtifact,
	type ReleaseChannel,
	VERSION,
} from "@wcws/shared";
import { and, eq, getTableColumns, isNull, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { publishPlatformEvent } from "../../events";
import type { GatewayHub } from "../gateway/hub";
import {
	controlUpdateActive,
	fetchRelease,
	loadSettings,
	loadVerifiedRelease,
	type UpdateDeps,
	type VerifiedRelease,
} from "./service";
import { resolveManifestUrl, siblingUrl } from "./url";

const log = getLogger("updates.agents");

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const GRANT_TTL_MS = 20 * 60_000;
/** Each file may be fetched a few times (a dropped connection retries), not more. */
const GRANT_MAX_DOWNLOADS = 3;
/** A node that has not reported the new version this long after the command did not take it. */
const UPDATING_WINDOW_MS = 10 * 60_000;
const AGENT_OP_TIMEOUT_MS = 12 * 60_000;
/**
 * How long new work is kept away from a node that was told to update. The swap on the node waits two minutes for the
 * new agent before it puts the old one back; either one connecting ends the hold sooner.
 */
const RESTART_HOLD_MS = 4 * 60_000;
/** The agent's answer when it has the new release ready and is about to be restarted into it. */
const StagedSchema = z.object({ status: z.literal("staged") });

const AGENT_UPDATE_FILES = ["release.json", "release.json.sig", "artifact"] as const;
type AgentUpdateFile = (typeof AGENT_UPDATE_FILES)[number];

type NodeRow = typeof node.$inferSelect;

/* ---------------------------------------------------------------- release files */

const releaseDir = (deps: UpdateDeps, version: string): string =>
	join(deps.config.dataDir, "releases", version);

async function sha256OfFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	await pipeline(createReadStream(path), async (source) => {
		for await (const chunk of source) hash.update(chunk as Buffer);
	});
	return hash.digest("hex");
}

async function writeAtomic(path: string, text: string): Promise<void> {
	const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
	await rename(tmp, path);
}

/**
 * Put the verified manifest, its signature and the agent package of a release on disk, ready to serve to nodes. The
 * package is fetched through the safe fetch (size capped by the signed size, SHA-256 checked against the signed
 * manifest) and kept; a copy that no longer matches is fetched again.
 */
async function prepareAgentRelease(
	deps: UpdateDeps,
	release: VerifiedRelease,
	artifact: ReleaseArtifact,
	channel: ReleaseChannel,
): Promise<string> {
	if (artifact.size > RELEASE_ARTIFACT_MAX_BYTES.agent) {
		throw new AppError("POLICY_VIOLATION", "The agent package is larger than the allowed size.");
	}
	const dir = releaseDir(deps, release.manifest.version);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeAtomic(join(dir, "release.json"), release.raw);
	await writeAtomic(join(dir, "release.json.sig"), release.signature);
	const path = join(dir, artifact.name);
	const existing = await stat(path).catch(() => null);
	if (
		existing?.isFile() &&
		existing.size === artifact.size &&
		(await sha256OfFile(path)) === artifact.sha256
	) {
		return dir;
	}
	await rm(path, { force: true });
	const part = `${path}.${randomBytes(6).toString("hex")}.part`;
	const url = siblingUrl(resolveManifestUrl(release.manifestUrl, channel), artifact.name);
	try {
		const res = await fetchRelease(url, {
			maxBytes: artifact.size,
			saveTo: part,
			timeoutMs: DOWNLOAD_TIMEOUT_MS,
		});
		if (res.status !== 200) {
			throw new AppError(
				"BAD_REQUEST",
				`The release server answered HTTP ${res.status} for the agent package.`,
			);
		}
		if (res.bytes !== artifact.size || res.sha256 !== artifact.sha256) {
			throw new AppError(
				"POLICY_VIOLATION",
				"The downloaded agent package does not match the size and SHA-256 in the signed manifest, so it was discarded.",
			);
		}
		await rename(part, path);
	} catch (e) {
		await rm(part, { force: true });
		throw e;
	}
	return dir;
}

/* ----------------------------------------------------------------------- grants */

type Grant = {
	nodeId: string;
	dir: string;
	artifactName: string;
	expiresAt: number;
	downloads: Map<AgentUpdateFile, number>;
};

/** In memory only: a grant is useless after a restart of the control plane, and the command that carries it expires in a minute anyway. */
const grants = new Map<string, Grant>();

function sweepGrants(now: number): void {
	for (const [id, grant] of grants) if (grant.expiresAt <= now) grants.delete(id);
}

function issueAgentUpdateGrant(
	nodeId: string,
	dir: string,
	artifactName: string,
	now: number = Date.now(),
): string {
	sweepGrants(now);
	const id = randomBytes(24).toString("base64url");
	grants.set(id, {
		nodeId,
		dir,
		artifactName,
		expiresAt: now + GRANT_TTL_MS,
		downloads: new Map(),
	});
	return id;
}

export type ServedFile = { path: string; size: number };

/**
 * The file a node may download under a grant, or null. A grant is bound to the node it was issued for, expires, and
 * allows each of the three files a few times; the path comes from the grant, never from the request.
 */
export async function consumeAgentUpdateGrant(
	grantId: string,
	nodeId: string,
	file: string,
	now: number = Date.now(),
): Promise<ServedFile | null> {
	const grant = grants.get(grantId);
	if (!grant || grant.nodeId !== nodeId || grant.expiresAt <= now) return null;
	const wanted = AGENT_UPDATE_FILES.find((f) => f === file);
	if (!wanted) return null;
	const used = grant.downloads.get(wanted) ?? 0;
	if (used >= GRANT_MAX_DOWNLOADS) return null;
	grant.downloads.set(wanted, used + 1);
	const path = join(grant.dir, wanted === "artifact" ? grant.artifactName : wanted);
	const info = await stat(path).catch(() => null);
	return info?.isFile() ? { path, size: info.size } : null;
}

/* -------------------------------------------------------------- attempt records */

const AttemptSchema = z.object({
	version: z.string(),
	at: z.iso.datetime(),
	/** Why an automatic update could not be started on the node. Absent when the node took the command. */
	error: z.string().optional(),
	/** The failure was announced, which happens once. */
	reported: z.boolean().optional(),
});
const attemptKey = (nodeId: string): string => `updates.agent.${nodeId}`;

async function readAttempt(
	db: Database,
	nodeId: string,
): Promise<z.infer<typeof AttemptSchema> | null> {
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(isNull(instanceSetting.organizationId), eq(instanceSetting.key, attemptKey(nodeId))),
			)
			.limit(1)
	)[0];
	const parsed = AttemptSchema.safeParse(row?.value);
	return parsed.success ? parsed.data : null;
}

async function writeAttempt(
	db: Database,
	nodeId: string,
	value: z.infer<typeof AttemptSchema>,
): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId: null, key: attemptKey(nodeId), value })
		.onConflictDoUpdate({
			target: [instanceSetting.key],
			targetWhere: isNull(instanceSetting.organizationId),
			set: { value, updatedAt: new Date() },
		});
}

/* ------------------------------------------------------------------- per-node state */

type AgentUpdateState =
	| "current"
	| "available"
	| "updating"
	| "failed"
	| "waiting"
	| "unsupported"
	| "manual"
	| "unknown";

type AgentUpdateRow = {
	nodeId: string;
	state: AgentUpdateState;
	agentVersion: string | null;
	reason: string | null;
	/** Set when an earlier command did not end with the node on the new version. */
	lastAttempt: { version: string; at: string } | null;
};

export type AgentUpdateOverview = {
	/** The agent version the fleet can be moved to: the release's agent package, once the control plane runs it. */
	target: { version: string; artifactName: string } | null;
	/** A newer release exists than this control plane runs: update the control plane first. */
	controlFirst: { version: string } | null;
	nodes: AgentUpdateRow[];
};

type NodeForUpdate = Pick<NodeRow, "id" | "runtime" | "status" | "agentVersion" | "capabilities">;

const NOT_ARRIVED =
	"The server did not come back on the new version, so it kept the old one. On the server, `journalctl -u wcws-agent-swap` says why.";

function rowState(
	n: NodeForUpdate,
	target: AgentUpdateOverview["target"],
	attempt: z.infer<typeof AttemptSchema> | null,
	online: boolean,
	now: number,
): Pick<AgentUpdateRow, "state" | "reason"> {
	if (!n.capabilities.includes("update")) {
		return n.runtime === "kubernetes"
			? {
					state: "manual",
					reason:
						"Update the agent's image or manifest in the cluster (docs/DEPLOY.md, Updating agents).",
				}
			: {
					state: "unsupported",
					reason:
						"This agent was installed without the update units. Reinstall it once with install-agent.sh from a current package.",
				};
	}
	if (!n.agentVersion)
		return { state: "unknown", reason: "The node has not reported its agent version yet." };
	if (!target) return { state: "current", reason: null };
	if (compareVersions(n.agentVersion, target.version) >= 0)
		return { state: "current", reason: null };
	if (attempt?.version === target.version) {
		if (attempt.error) return { state: "failed", reason: attempt.error };
		if (now - Date.parse(attempt.at) < UPDATING_WINDOW_MS) {
			return { state: "updating", reason: "Waiting for the node to restart on the new version." };
		}
		return { state: "failed", reason: NOT_ARRIVED };
	}
	if (!online) return { state: "waiting", reason: "The node is offline." };
	return { state: "available", reason: null };
}

export async function buildAgentOverview(
	deps: UpdateDeps,
	nodes: readonly NodeForUpdate[],
	isOnline: (nodeId: string) => boolean,
	now: Date = new Date(),
): Promise<AgentUpdateOverview> {
	const release = await loadVerifiedRelease(deps, now);
	const target = release ? agentTargetFor(release.manifest, VERSION) : null;
	const controlFirst =
		release && compareVersions(release.manifest.version, VERSION) > 0
			? { version: release.manifest.version }
			: null;
	const view: AgentUpdateOverview["target"] = target
		? { version: target.version, artifactName: target.artifact.name }
		: null;
	const rows: AgentUpdateRow[] = [];
	for (const n of nodes) {
		const attempt = await readAttempt(deps.db, n.id);
		const { state, reason } = rowState(n, view, attempt, isOnline(n.id), now.getTime());
		const current =
			n.agentVersion !== null &&
			view !== null &&
			compareVersions(n.agentVersion, view.version) >= 0;
		rows.push({
			nodeId: n.id,
			state,
			agentVersion: n.agentVersion,
			reason,
			lastAttempt:
				attempt && !current && state !== "updating"
					? { version: attempt.version, at: attempt.at }
					: null,
		});
	}
	return { target: view, controlFirst, nodes: rows };
}

/* ------------------------------------------------------------------ the command */

/** The node has work that a restart of its agent would cut off. Nothing failed: the update waits for it. */
class AgentBusyError extends AppError {
	constructor(what: string) {
		super("CONFLICT", `This server is busy: ${what}. Update its agent when that has finished.`);
	}
}

/**
 * A deployment or a database import on the node, in words. Both send the node several commands in a row, and an
 * agent restart between two of them would leave the work half done (an import: the target emptied and not filled).
 */
async function flowOn(db: Database, nodeId: string): Promise<string | null> {
	const deploying = await db
		.select({ id: deployment.id })
		.from(deployment)
		.innerJoin(service, eq(service.id, deployment.serviceId))
		.where(
			and(
				notInArray(deployment.status, [...DEPLOYMENT_TERMINAL]),
				or(eq(deployment.nodeId, nodeId), eq(service.nodeId, nodeId)),
			),
		)
		.limit(1);
	if (deploying.length > 0) return "a deployment is running on it";
	const importing = await db
		.select({ id: databaseImport.id })
		.from(databaseImport)
		.innerJoin(service, eq(service.id, databaseImport.serviceId))
		.where(and(eq(databaseImport.status, "running"), eq(service.nodeId, nodeId)))
		.limit(1);
	return importing.length > 0 ? "a database import is running on it" : null;
}

/**
 * Move one node to the agent package of the verified release: fetch the package into the control plane (verified
 * against the signed manifest), issue a grant bound to that node, and send the signed `agent.update` command. The
 * node downloads the manifest, its signature and the package from the gateway and verifies them itself.
 *
 * The agent stops for a few seconds when it swaps, which would cut off whatever it is doing. So a busy node is
 * refused, and from the moment the command is sent until the agent is back, the hub refuses new work for the node.
 */
export async function updateAgent(
	deps: UpdateDeps,
	hub: GatewayHub,
	target: NodeForUpdate & { id: string },
	now: Date = new Date(),
): Promise<{ version: string }> {
	const release = await loadVerifiedRelease(deps, now);
	if (!release) {
		throw new AppError("CONFLICT", "There is no verified release. Check for updates first.");
	}
	const wanted = agentTargetFor(release.manifest, VERSION);
	if (!wanted) {
		throw new AppError(
			"CONFLICT",
			compareVersions(release.manifest.version, VERSION) > 0
				? `Update the control plane to ${release.manifest.version} first: agents never move ahead of it.`
				: "The published release has no agent package.",
		);
	}
	if (!target.capabilities.includes("update")) {
		throw new AppError(
			"CONFLICT",
			"This node's agent cannot update itself (see the node's update status).",
		);
	}
	if (!target.agentVersion || compareVersions(target.agentVersion, wanted.version) >= 0) {
		throw new AppError("CONFLICT", "This node already runs that agent version or a newer one.");
	}
	const attempt = await readAttempt(deps.db, target.id);
	if (
		attempt?.version === wanted.version &&
		!attempt.error &&
		now.getTime() - Date.parse(attempt.at) < UPDATING_WINDOW_MS
	) {
		throw new AppError("CONFLICT", "This node was already told to update; wait for it to restart.");
	}
	if (!hub.isOnline(target.id)) throw new AppError("AGENT_OFFLINE", "The node is offline.");
	const settings = await loadSettings(deps);
	const dir = await prepareAgentRelease(deps, release, wanted.artifact, settings.channel);
	const grantId = issueAgentUpdateGrant(target.id, dir, wanted.artifact.name, now.getTime());
	const flow = await flowOn(deps.db, target.id);
	if (flow) throw new AgentBusyError(flow);
	// Nothing is awaited between this look and the hold, so no command can slip in between.
	if (hub.working(target.id) > 0) {
		throw new AgentBusyError("a command or a terminal is still running on it");
	}
	const lift = hub.holdWork(target.id, RESTART_HOLD_MS);
	let result: unknown;
	try {
		result = await hub.call(
			target.id,
			{
				kind: "agent.update",
				version: wanted.version,
				artifactName: wanted.artifact.name,
				sizeBytes: wanted.artifact.size,
				sha256: wanted.artifact.sha256,
				grantId,
			},
			{ timeoutMs: AGENT_OP_TIMEOUT_MS },
		);
	} catch (err) {
		lift();
		throw err;
	}
	// Only a staged update restarts the agent.
	if (!StagedSchema.safeParse(result).success) lift();
	await writeAttempt(deps.db, target.id, { version: wanted.version, at: now.toISOString() });
	return { version: wanted.version };
}

/* ------------------------------------------------------------ following the control plane */

/**
 * `off`: the setting is off. `idle`: nothing to do, or every server left is busy or offline. `waiting`: the control
 * plane is being updated, or a server is restarting into the new agent. `stopped`: a server did not take the update.
 * `sent`: one server was told to update.
 */
export type AutoUpdateTick = "off" | "idle" | "waiting" | "stopped" | "sent";

/** Tell the operator organization, once, that a server did not take the agent update. */
async function reportFailure(
	deps: UpdateDeps,
	row: NodeRow,
	version: string,
	reason: string,
	now: Date,
): Promise<void> {
	const attempt = await readAttempt(deps.db, row.id);
	if (attempt?.version !== version || attempt.reported) return;
	await writeAttempt(deps.db, row.id, { ...attempt, reported: true });
	log.warn({ nodeId: row.id, version, reason }, "automatic agent updates stopped");
	publishPlatformEvent({
		kind: "update.agent_failed",
		organizationId: row.organizationId,
		at: now.toISOString(),
		nodeId: row.id,
		version,
		agentVersion: row.agentVersion,
		reason,
	});
}

/**
 * One step of "servers follow the control plane": move at most one server to the agent of the release the control
 * plane runs. It only ever sends what "Update agent" sends, so the server verifies the signed release itself and
 * puts the old agent back when the new one does not connect. On top of that:
 *
 * - never while the control plane itself is being updated, and never to a version ahead of it;
 * - one server at a time, and the next one only after the last one reported the new version;
 * - never a server that is busy (`updateAgent`);
 * - a server that did not take the update stops the rollout for that version: it is announced once and the others
 *   keep their agent until someone has looked. Pressing "Update agent" on that server, with success, resumes it;
 * - a failure is announced on the step after it was recorded, when the server still reports the old agent. A
 *   command whose answer was lost (a timeout) may have been taken, and then nothing failed.
 */
export async function autoUpdateAgents(
	deps: UpdateDeps,
	hub: GatewayHub,
	now: Date = new Date(),
): Promise<AutoUpdateTick> {
	if (!(await loadSettings(deps)).autoAgents) return "off";
	if (await controlUpdateActive(deps, now)) return "waiting";
	const rows = await deps.db
		.select(getTableColumns(node))
		.from(node)
		.innerJoin(organization, eq(organization.id, node.organizationId))
		.where(and(eq(organization.isOperator, true), isNull(node.revokedAt)))
		.orderBy(node.createdAt, node.id);
	const { target, nodes } = await buildAgentOverview(deps, rows, (id) => hub.isOnline(id), now);
	if (!target) return "idle";
	if (nodes.some((n) => n.state === "updating")) return "waiting";
	const rowOf = (id: string) => rows.find((r) => r.id === id);
	const failed = nodes.find((n) => n.state === "failed");
	const failedRow = failed && rowOf(failed.nodeId);
	if (failed && failedRow) {
		await reportFailure(deps, failedRow, target.version, failed.reason ?? NOT_ARRIVED, now);
		return "stopped";
	}
	for (const candidate of nodes) {
		const row = candidate.state === "available" ? rowOf(candidate.nodeId) : undefined;
		if (!row) continue;
		try {
			await updateAgent(deps, hub, row, now);
		} catch (err) {
			// Busy or gone for a moment: this server is looked at again on the next step.
			if (err instanceof AgentBusyError) continue;
			if (isAppError(err) && (err.code === "AGENT_OFFLINE" || err.code === "RATE_LIMITED"))
				continue;
			log.error({ err, nodeId: row.id }, "automatic agent update failed");
			await writeAttempt(deps.db, row.id, {
				version: target.version,
				at: now.toISOString(),
				error: isAppError(err) ? err.message : "The update could not be started.",
			});
			return "stopped";
		}
		await appendAudit(deps.db, {
			organizationId: row.organizationId,
			actorType: "system",
			actorLabel: "agent-updates",
			action: "update.agent",
			resourceType: "node",
			resourceId: row.id,
			resourceName: row.name,
			metadata: { from: row.agentVersion, to: target.version, automatic: true },
		});
		return "sent";
	}
	return "idle";
}
