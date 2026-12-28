import { node, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	ALL_INTERFACES_BIND_ADDRESS,
	AppError,
	type DatabaseEngine,
	expectedAddressOf,
	K8S_NODEPORT_MAX,
	K8S_NODEPORT_MIN,
	RESERVED_HOST_PORTS,
	type ServiceSpec,
} from "@wcws/shared";
import { databaseCatalog } from "@wcws/templates";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { audit, type OrgContext } from "../../trpc";
import { updateServiceSpec } from "../service/service";
import { getOrgPolicy } from "../settings/service";
import { getDeployEngine } from "../template/engine-port";
import { connectionString, describeDatabase, loadDatabase, MASK } from "./service";

const log = getLogger("database.external");

/** Offset from the engine's own port to the first suggestion (5432 gives 15432). */
const SUGGESTION_OFFSET = 10_000;
const MAX_HOST_PORT = 65_535;
const MIN_EXTERNAL_PORT = 1024;

export const ExternalAccessInput = z.object({
	id: z.string().min(1).max(64),
	enabled: z.boolean(),
	/** The port on the server. Defaults to the suggestion when enabling. */
	port: z.number().int().min(MIN_EXTERNAL_PORT).max(MAX_HOST_PORT).optional(),
});
export type ExternalAccessInput = z.infer<typeof ExternalAccessInput>;

export type ExternalAccess = {
	enabled: boolean;
	/** The port published on the server while enabled. */
	port: number | null;
	/** The engine's own port inside the container. */
	containerPort: number;
	/** The server's public address as Berth knows it; null when it does not know. */
	host: string | null;
	nodeName: string;
	/** A free port Berth knows of on this server. It only sees services that Berth runs itself. */
	suggestedPort: number;
	/** Whether the toggle can be switched on, and when not, why. Computed here so people without settings access still see it. */
	canEnable: boolean;
	disabledReason: string | null;
	/** The URL with the password masked; only while enabled. */
	connectionString: string | null;
};

const POLICY_PAGE = "Settings, Policy";

function dbPortIndex(spec: ServiceSpec, engine: DatabaseEngine): number {
	const index = spec.ports.findIndex(
		(p) => p.container === databaseCatalog[engine].port && p.protocol === "tcp",
	);
	if (index < 0) throw new AppError("INTERNAL", "The database has no port entry for its engine.");
	return index;
}

/** The first free port from the suggestion upwards. Kubernetes publishes NodePorts, which have their own range. */
function suggestPort(
	engine: DatabaseEngine,
	kubernetes: boolean,
	taken: ReadonlySet<number>,
): number {
	const [first, last] = kubernetes
		? [K8S_NODEPORT_MIN, K8S_NODEPORT_MAX]
		: [databaseCatalog[engine].port + SUGGESTION_OFFSET, MAX_HOST_PORT];
	for (let port = first; port <= last; port++) {
		if (!taken.has(port) && RESERVED_HOST_PORTS[port] === undefined) return port;
	}
	return first;
}

/** Host ports that other Berth services already publish on this node. Containers Berth did not start are invisible. */
async function publishedPortsOn(
	ctx: Pick<OrgContext, "deps" | "org">,
	nodeId: string,
	exceptServiceId: string,
): Promise<Set<number>> {
	const rows = await ctx.deps.db
		.select({ id: service.id, spec: service.spec })
		.from(service)
		.where(
			and(
				eq(service.organizationId, ctx.org.orgId),
				eq(service.nodeId, nodeId),
				sql`jsonb_path_exists(${service.spec}, '$.ports[*].publish')`,
			),
		);
	const taken = new Set<number>();
	for (const r of rows) {
		if (r.id === exceptServiceId) continue;
		for (const p of r.spec.ports ?? []) if (p.publish) taken.add(p.publish.hostPort);
	}
	return taken;
}

export async function describeExternalAccess(
	ctx: Pick<OrgContext, "repo" | "deps" | "org">,
	id: string,
	password: string | null = null,
): Promise<ExternalAccess> {
	const row = await loadDatabase(ctx, id);
	const db = describeDatabase(row);
	const nodeId = row.nodeId ?? row.spec.nodeId;
	const target = await ctx.repo.selectOne(node, eq(node.id, nodeId));
	const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
	const entry = row.spec.ports[dbPortIndex(row.spec, db.engine)];
	const published = entry?.publish;
	const kubernetes = target?.runtime === "kubernetes";
	const taken = await publishedPortsOn(ctx, nodeId, row.id);

	let disabledReason: string | null = null;
	if (!target) disabledReason = "The server that runs this database no longer exists.";
	else if (target.status === "revoked") disabledReason = `Server ${target.name} is revoked.`;
	else if (!policy.allowPublishedPorts) {
		disabledReason = `Published ports are turned off by the organization policy. An owner or admin can allow them under ${POLICY_PAGE}.`;
	} else if (!policy.allowPublishOnAllInterfaces) {
		disabledReason = `The organization policy does not allow publishing a port on all interfaces, which reaching the database from the internet needs. An owner or admin can allow it under ${POLICY_PAGE}.`;
	} else if (row.desiredState === "stopped") {
		disabledReason = "The database is stopped. Start it first.";
	}

	const host = target ? expectedAddressOf(target.info) : null;
	const port = published?.hostPort ?? null;
	return {
		enabled: published !== undefined,
		port,
		containerPort: databaseCatalog[db.engine].port,
		host,
		nodeName: target?.name ?? "unknown",
		suggestedPort: suggestPort(db.engine, kubernetes, taken),
		canEnable: disabledReason === null,
		disabledReason,
		connectionString:
			port === null
				? null
				: connectionString(row, password ?? MASK, { host: host ?? "<server address>", port }),
	};
}

export type ExternalAccessResult = {
	access: ExternalAccess;
	/** The deployment that applies the change, when one was needed and could be queued. */
	deploymentId: string | null;
	deployError: string | null;
};

/**
 * Publishes the database port on the server's public interface, or takes it back. The change is a new revision (so
 * the organization policy, port conflicts and the audit trail are the ones every spec change gets) and a redeploy,
 * which restarts the database. It is off unless somebody turns it on.
 */
export async function setExternalAccess(
	ctx: OrgContext,
	input: ExternalAccessInput,
): Promise<ExternalAccessResult> {
	if (!ctx.perms.has("service:update")) {
		throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
	const row = await loadDatabase(ctx, input.id);
	const db = describeDatabase(row);
	if (row.desiredState === "stopped") {
		throw new AppError(
			"CONFLICT",
			"The database is stopped. Start it before you change external access.",
		);
	}
	const index = dbPortIndex(row.spec, db.engine);
	const current = await describeExternalAccess(ctx, row.id);
	if (input.enabled && input.port === undefined && current.enabled) {
		return { access: current, deploymentId: null, deployError: null };
	}
	const hostPort = input.enabled ? (input.port ?? current.suggestedPort) : null;

	const spec: ServiceSpec = {
		...row.spec,
		ports: row.spec.ports.map((p, i) => {
			if (i !== index) return p;
			if (hostPort === null) {
				const { publish: _removed, ...rest } = p;
				return rest;
			}
			return { ...p, publish: { hostPort, bindAddress: ALL_INTERFACES_BIND_ADDRESS } };
		}),
	};
	const applied = await updateServiceSpec(
		ctx,
		row.id,
		spec,
		hostPort === null ? "External access turned off" : `External access on, port ${hostPort}`,
		"database.external_access",
	);
	if (!applied.changed) {
		return {
			access: await describeExternalAccess(ctx, row.id),
			deploymentId: null,
			deployError: null,
		};
	}
	await audit.record(ctx, {
		action: "database.external_access",
		resourceType: "service",
		resourceId: row.id,
		resourceName: row.name,
		metadata: {
			enabled: hostPort !== null,
			engine: db.engine,
			...(hostPort === null ? {} : { hostPort, bindAddress: ALL_INTERFACES_BIND_ADDRESS }),
			revision: applied.revision,
		},
	});

	let deploymentId: string | null = null;
	let deployError: string | null = null;
	try {
		({ deploymentId } = await getDeployEngine().deploy({
			serviceId: row.id,
			trigger: { type: "manual", userId: ctx.user.id },
		}));
	} catch (err) {
		deployError =
			err instanceof AppError
				? err.message
				: "The deployment could not be queued. Deploy the database again.";
		if (!(err instanceof AppError)) log.error({ err, serviceId: row.id }, "queueing failed");
	}
	return { access: await describeExternalAccess(ctx, row.id), deploymentId, deployError };
}
