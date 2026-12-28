import { certSha256Fingerprint, randomToken, sha256Hex } from "@wcws/crypto";
import { enrollToken, instanceSetting, node, type ScopedRepo, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AGENT_ROUTES,
	type AgentHello,
	type AgentHub,
	AppError,
	isAppError,
	JOIN_TOKEN_PREFIX,
	type JoinTokenPayload,
	LOCAL_NODE_SETTING_KEY,
	type NodeStatus,
	newId,
	type RuntimeKind,
} from "@wcws/shared";
import { and, count, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "../../config";
import type { Deps } from "../../deps";
import { iso } from "../../util";
import { dnsIsCurrent, loadNodeDnsProviders } from "../dnsProvider/service";
import { type GatewayConfig, loadGatewayConfig } from "../gateway/config";
import { tryGetGatewayHub } from "../gateway/hub";
import { ensurePki, readCaCert } from "../gateway/pki";
import { getOrgPolicy } from "../settings/service";

const log = getLogger("node");

const ENROLL_TOKEN_TTL_MS = 15 * 60_000;
/** The agent allows ten minutes for node.prepare (pulling and starting the edge proxy). */
const PREPARE_TIMEOUT_MS = 10 * 60_000 + 30_000;

const gatewayConfigs = new WeakMap<Config, GatewayConfig>();

/** Gateway settings for this process, resolved once per Config. */
export function gatewayConfigFor(config: Config): GatewayConfig {
	let resolved = gatewayConfigs.get(config);
	if (!resolved) {
		resolved = loadGatewayConfig(config);
		gatewayConfigs.set(config, resolved);
	}
	return resolved;
}

const PrepareStateSchema = z.object({
	ok: z.boolean(),
	at: z.string(),
	httpPort: z.number().int(),
	httpsPort: z.number().int(),
	error: z.string().optional(),
	/** DNS provider id to the time its credentials last changed, for the providers the edge proxy was started with. */
	dnsProviders: z.record(z.string(), z.string()).optional(),
});
export type PrepareState = z.infer<typeof PrepareStateSchema>;

/** The edge preparation outcome is kept in `node.info.prepare` next to the facts the agent reports. */
function readPrepare(info: Record<string, unknown>): PrepareState | null {
	const parsed = PrepareStateSchema.safeParse(info.prepare);
	return parsed.success ? parsed.data : null;
}

export type NodeRow = typeof node.$inferSelect;

export type NodeDto = {
	id: string;
	name: string;
	status: NodeStatus;
	runtime: RuntimeKind;
	capabilities: string[];
	hostname: string | null;
	agentVersion: string | null;
	/** Facts reported by the agent (os, arch, cpus, memory, engine version). */
	info: Record<string, unknown>;
	prepare: PrepareState | null;
	labels: Record<string, string>;
	/** True for the server the control plane itself runs on (single-server installs): the UI shows it as "This server". */
	local: boolean;
	serviceCount: number;
	certExpiresAt: string | null;
	lastSeenAt: string | null;
	revokedAt: string | null;
	createdAt: string;
	updatedAt: string;
};

/** Hub (live socket) wins; otherwise the stored status tells "never connected" from "went away". */
export function deriveStatus(
	row: Pick<NodeRow, "revokedAt" | "status">,
	online: boolean,
): NodeStatus {
	if (row.revokedAt) return "revoked";
	if (online) return "online";
	return row.status === "pending" ? "pending" : "offline";
}

/**
 * The node of the server the control plane runs on, in single-server installs: the one the join token of
 * `wcws enroll-local` enrolled. Null when there is none, so installs that never used the setting see nothing.
 */
export async function localNodeId(db: Deps["db"], organizationId: string): Promise<string | null> {
	const marker = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, organizationId),
					eq(instanceSetting.key, LOCAL_NODE_SETTING_KEY),
				),
			)
			.limit(1)
	)[0]?.value as { tokenId?: unknown } | undefined;
	if (typeof marker?.tokenId !== "string") return null;
	const token = (
		await db
			.select({ nodeId: enrollToken.usedByNodeId })
			.from(enrollToken)
			.where(eq(enrollToken.id, marker.tokenId))
			.limit(1)
	)[0];
	return token?.nodeId ?? null;
}

export function toNodeDto(
	row: NodeRow,
	online: boolean,
	serviceCount: number,
	local = false,
): NodeDto {
	const { prepare: _prepare, ...info } = row.info;
	return {
		id: row.id,
		name: row.name,
		status: deriveStatus(row, online),
		runtime: row.runtime as RuntimeKind,
		capabilities: row.capabilities,
		hostname: row.hostname,
		agentVersion: row.agentVersion,
		info,
		prepare: readPrepare(row.info),
		labels: row.labels,
		local,
		serviceCount,
		certExpiresAt: row.certExpiresAt ? iso(row.certExpiresAt) : null,
		lastSeenAt: row.lastSeenAt ? iso(row.lastSeenAt) : null,
		revokedAt: row.revokedAt ? iso(row.revokedAt) : null,
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

/** Join token carrying the gateway location, the CA pin and the single-use secret. */
function encodeJoinToken(payload: JoinTokenPayload): string {
	return `${JOIN_TOKEN_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}

function enrollUrlFor(gatewayUrl: string): string {
	const url = new URL(gatewayUrl);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}${AGENT_ROUTES.enroll}`;
	url.search = "";
	url.hash = "";
	return url.toString();
}

/**
 * Store a new single-use enroll token (hash only) and return the join token string. The string is
 * the only place the secret ever exists, so it cannot be retrieved again.
 */
export async function mintEnrollToken(
	deps: Pick<Deps, "db" | "keyring" | "config">,
	input: {
		organizationId: string;
		name: string;
		runtime: RuntimeKind;
		createdBy: string | null;
		now?: Date;
	},
	db: Pick<Deps["db"], "insert"> = deps.db,
): Promise<{ id: string; token: string; expiresAt: Date }> {
	const gw = gatewayConfigFor(deps.config);
	const caPem =
		(await readCaCert(deps.db)) ?? (await ensurePki(deps.db, deps.keyring, gw.hosts)).caCertPem;
	const secret = randomToken(32);
	const now = input.now ?? new Date();
	const expiresAt = new Date(now.getTime() + ENROLL_TOKEN_TTL_MS);
	const id = newId("enr");
	await db.insert(enrollToken).values({
		id,
		organizationId: input.organizationId,
		name: input.name,
		tokenHash: sha256Hex(secret),
		runtime: input.runtime,
		expiresAt,
		createdBy: input.createdBy,
	});
	return {
		id,
		expiresAt,
		token: encodeJoinToken({
			gateway: gw.url,
			enrollUrl: enrollUrlFor(gw.url),
			caSha256: certSha256Fingerprint(caPem),
			secret,
		}),
	};
}

/**
 * Agent connected and said hello: record what it reported. `connectedFrom` is the address the agent's connection came
 * from as the gateway saw it; it is the only address fact a node has (the agent reports none), kept next to the
 * reported facts so the domain check can compare a name with it.
 */
export async function recordHello(
	db: Deps["db"],
	nodeId: string,
	hello: AgentHello,
	now: Date = new Date(),
	connectedFrom?: string,
): Promise<void> {
	const info = { ...hello.info, ...(connectedFrom ? { connectedFrom } : {}) };
	await db
		.update(node)
		.set({
			status: "online",
			capabilities: hello.capabilities,
			hostname: hello.info.hostname,
			agentVersion: hello.agentVersion,
			// Keep the prepare outcome: it is ours, not the agent's.
			info: sql`${JSON.stringify(info)}::jsonb || case when ${node.info} ? 'prepare' then jsonb_build_object('prepare', ${node.info} -> 'prepare') else '{}'::jsonb end`,
			lastSeenAt: now,
			updatedAt: now,
		})
		.where(eq(node.id, nodeId));
}

/** Connection closed. A revoked node keeps its revoked status. */
export async function recordOffline(
	db: Deps["db"],
	nodeId: string,
	now: Date = new Date(),
): Promise<void> {
	await db
		.update(node)
		.set({ status: "offline", lastSeenAt: now, updatedAt: now })
		.where(
			sql`${node.id} = ${nodeId} and ${node.revokedAt} is null and ${node.status} <> 'pending'`,
		);
}

/**
 * Heartbeats prove liveness; the row is only rewritten when the last write is older than `minGapMs`. The cutoff
 * goes through typed operators: a `Date` inside a raw `sql` template is rejected by the driver, which once made
 * every one of these writes fail (and only warn), leaving "last seen" at the time of the last reconnect.
 */
export async function touchLastSeen(
	db: Deps["db"],
	nodeId: string,
	now: Date = new Date(),
	minGapMs = 30_000,
): Promise<void> {
	await db
		.update(node)
		.set({ lastSeenAt: now })
		.where(
			and(
				eq(node.id, nodeId),
				or(isNull(node.lastSeenAt), lt(node.lastSeenAt, new Date(now.getTime() - minGapMs))),
			),
		);
}

export function prepareIsCurrent(
	info: Record<string, unknown>,
	edge: GatewayConfig["edge"],
): boolean {
	const state = readPrepare(info);
	return (
		state?.ok === true && state.httpPort === edge.httpPort && state.httpsPort === edge.httpsPort
	);
}

async function savePrepare(db: Deps["db"], nodeId: string, state: PrepareState): Promise<void> {
	await db
		.update(node)
		.set({
			info: sql`${node.info} || ${JSON.stringify({ prepare: state })}::jsonb`,
			updatedAt: new Date(),
		})
		.where(eq(node.id, nodeId));
}

const inFlightPrepare = new Map<string, Promise<PrepareState>>();

/**
 * Send `node.prepare` (edge proxy / ingress setup) and remember the outcome on the node row. The
 * agent op is idempotent. Concurrent requests for one node share one call. Throws the agent's error
 * after recording it, so callers that surface errors (the `prepare` procedure) can rethrow.
 */
export function prepareNode(
	deps: Pick<Deps, "db" | "config" | "keyring">,
	hub: AgentHub,
	target: { id: string; organizationId: string },
	/** Providers the service being deployed needs, on top of what the node's services already use. */
	extraDnsProviderIds: readonly string[] = [],
): Promise<PrepareState> {
	const running = inFlightPrepare.get(target.id);
	if (running) return running;
	const work = (async (): Promise<PrepareState> => {
		const { edge } = gatewayConfigFor(deps.config);
		const { acmeEmail } = await getOrgPolicy(deps.db, target.organizationId);
		const base = {
			at: new Date().toISOString(),
			httpPort: edge.httpPort,
			httpsPort: edge.httpsPort,
		};
		try {
			// Only Docker nodes run DNS challenges themselves, and only with an ACME account to challenge for.
			const runtime = (
				await deps.db
					.select({ runtime: node.runtime })
					.from(node)
					.where(eq(node.id, target.id))
					.limit(1)
			)[0]?.runtime;
			const dns =
				runtime === "docker" && acmeEmail
					? await loadNodeDnsProviders(
							deps.db,
							deps.keyring,
							target.organizationId,
							target.id,
							extraDnsProviderIds,
						)
					: { providers: [], versions: {} };
			await hub.call(
				target.id,
				{
					kind: "node.prepare",
					ingress: {
						httpPort: edge.httpPort,
						httpsPort: edge.httpsPort,
						...(acmeEmail ? { acmeEmail } : {}),
						...(dns.providers.length > 0 ? { dnsProviders: dns.providers } : {}),
					},
				},
				{ timeoutMs: PREPARE_TIMEOUT_MS },
			);
			const state: PrepareState = {
				...base,
				ok: true,
				...(Object.keys(dns.versions).length > 0 ? { dnsProviders: dns.versions } : {}),
			};
			await savePrepare(deps.db, target.id, state);
			return state;
		} catch (err) {
			const message = isAppError(err) ? err.message : "Preparing the node failed.";
			if (!isAppError(err))
				log.error({ nodeId: target.id, err }, "node.prepare failed unexpectedly");
			await savePrepare(deps.db, target.id, { ...base, ok: false, error: message });
			throw err instanceof AppError ? err : new AppError("INTERNAL", message);
		}
	})();
	inFlightPrepare.set(target.id, work);
	const clear = () => inFlightPrepare.delete(target.id);
	work.then(clear, clear);
	return work;
}

/**
 * Push rotated DNS credentials to every online Docker node that serves a domain through the provider. Each node is
 * prepared again, which replaces the edge proxy container only when its configuration changed.
 */
export async function prepareNodesUsingDnsProvider(
	deps: Pick<Deps, "db" | "config" | "keyring">,
	organizationId: string,
	providerId: string,
): Promise<void> {
	const hub = tryGetGatewayHub();
	if (!hub) return;
	const rows = await deps.db.execute<{ node_id: string }>(sql`
		select distinct s.node_id
		from service s, jsonb_array_elements(coalesce(s.spec -> 'domains', '[]'::jsonb)) as d(value)
		where s.organization_id = ${organizationId} and s.node_id is not null
			and d.value ->> 'dnsProviderId' = ${providerId}
	`);
	for (const { node_id: nodeId } of rows) {
		if (hub.isOnline(nodeId)) await prepareNode(deps, hub, { id: nodeId, organizationId });
	}
}

/**
 * Make sure the node's edge proxy already holds the DNS providers (at their current credential version) that a
 * workload about to be applied needs. Prepares the node again when it does not, and fails when the proxy still lacks
 * them afterwards (for example because the organization has no ACME email).
 */
export async function ensureNodeDnsProviders(
	deps: Pick<Deps, "db" | "config" | "keyring">,
	hub: AgentHub,
	target: { id: string; organizationId: string },
	providerIds: readonly string[],
): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const { versions } = await loadNodeDnsProviders(
			deps.db,
			deps.keyring,
			target.organizationId,
			target.id,
			providerIds,
		);
		const row = (
			await deps.db.select({ info: node.info }).from(node).where(eq(node.id, target.id)).limit(1)
		)[0];
		if (row && dnsIsCurrent(readPrepare(row.info)?.dnsProviders, versions)) return;
		if (attempt < 2) await prepareNode(deps, hub, target, providerIds);
	}
	throw new AppError(
		"RUNTIME_ERROR",
		"The node's edge proxy did not take the DNS provider for this service's domains. Check that the organization policy has an ACME email, then deploy again.",
	);
}

/** Services placed on each of `nodeIds` (organization-scoped through `repo`). */
export async function serviceCounts(
	db: Deps["db"],
	repo: ScopedRepo,
	nodeIds: string[],
): Promise<Map<string, number>> {
	if (nodeIds.length === 0) return new Map();
	const rows = await db
		.select({ nodeId: service.nodeId, count: count() })
		.from(service)
		.where(repo.where(service, inArray(service.nodeId, nodeIds)))
		.groupBy(service.nodeId);
	return new Map(rows.flatMap((r) => (r.nodeId ? [[r.nodeId, r.count] as const] : [])));
}
