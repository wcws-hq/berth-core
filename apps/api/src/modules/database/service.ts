import { randomInt } from "node:crypto";
import type { Keyring } from "@wcws/crypto";
import {
	backupRun,
	type DbOrTx,
	deployment,
	environment,
	project,
	scoped,
	secret,
	service,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type DatabaseEngine,
	DatabaseEngineSchema,
	type DatabaseLink,
	DEPLOYMENT_TERMINAL,
	type DeploymentStatus,
	databaseMemoryMiB,
	slug,
} from "@wcws/shared";
import { buildDatabaseSpec, databaseCatalog } from "@wcws/templates";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { imageScanSummaries } from "../imageScan";
import { imageUpdateViews } from "../imageUpdate";
import { getDeployEngine } from "../template/engine-port";
import {
	insertSecrets,
	type ProvisionedService,
	provisionService,
	recordPolicyViolation,
	secretValueAad,
} from "../template/provision";

const log = getLogger("database");

const Id = z.string().min(1).max(64);
const Identifier = z
	.string()
	.regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "letters, digits and underscores");

/** Volume and memory presets; either can be overridden per request. */
const SIZE_PRESETS = {
	small: { volumeGiB: 5, memoryMiB: 512 },
	medium: { volumeGiB: 20, memoryMiB: 1024 },
	large: { volumeGiB: 100, memoryMiB: 4096 },
} as const;

export const DatabaseCreateInput = z.object({
	environmentId: Id,
	nodeId: Id,
	engine: DatabaseEngineSchema,
	/** Defaults to the engine's default version (see `database.catalog`). */
	version: z.string().min(1).max(32).optional(),
	name: slug,
	databaseName: Identifier.optional(),
	username: Identifier.optional(),
	size: z.enum(["small", "medium", "large"]).default("small"),
	volumeGiB: z.number().int().min(1).max(10_000).optional(),
	memoryMiB: z.number().int().min(32).max(262_144).optional(),
});
export type DatabaseCreateInput = z.infer<typeof DatabaseCreateInput>;

export const DatabaseDeleteInput = z.object({
	id: Id,
	/** Also delete the data volumes and the generated credentials. Irreversible; needs `confirm`. */
	purgeVolumes: z.boolean().default(false),
	/** Must equal the service name when `purgeVolumes` is set. */
	confirm: z.string().max(64).optional(),
	/** Remove the record even when the node cannot be reached; the workload may keep running there. */
	force: z.boolean().default(false),
});
export type DatabaseDeleteInput = z.infer<typeof DatabaseDeleteInput>;

export function catalog() {
	return DatabaseEngineSchema.options.map((engine) => {
		const info = databaseCatalog[engine];
		return {
			engine,
			label: info.label,
			port: info.port,
			defaultVersion: info.defaultVersion,
			versions: info.versions.map((v) => ({ version: v.version, image: v.image })),
			backups: engine !== "redis",
		};
	});
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Alphanumeric only, so the value is safe in URLs and connection strings without escaping. */
export function generatePassword(length = 32): string {
	let out = "";
	for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
	return out;
}

/** Environment variable each engine reads the database user's password from. */
const PASSWORD_ENV: Record<DatabaseEngine, string> = {
	postgres: "POSTGRES_PASSWORD",
	mysql: "MYSQL_PASSWORD",
	mariadb: "MARIADB_PASSWORD",
	mongo: "MONGO_INITDB_ROOT_PASSWORD",
	redis: "REDIS_PASSWORD",
};
const ROOT_PASSWORD_ENV: Partial<Record<DatabaseEngine, string>> = {
	mysql: "MYSQL_ROOT_PASSWORD",
	mariadb: "MARIADB_ROOT_PASSWORD",
};

type ServiceRow = typeof service.$inferSelect;
type DatabaseDescriptor = NonNullable<ServiceRow["spec"]["database"]>;

export function describeDatabase(row: ServiceRow): DatabaseDescriptor {
	const db = row.spec.database;
	if (!db) throw new AppError("NOT_FOUND", "Database not found");
	return db;
}

/** Name of the secret holding the database user's password (and the root password, when the engine has one). */
export function passwordSecretNames(row: ServiceRow): { password: string; root: string | null } {
	const db = describeDatabase(row);
	const nameFor = (env: string | undefined): string | null =>
		env ? (row.spec.secretEnv.find((s) => s.name === env)?.secretName ?? null) : null;
	const password = nameFor(PASSWORD_ENV[db.engine]);
	if (!password) throw new AppError("INTERNAL", "The database has no password secret");
	return { password, root: nameFor(ROOT_PASSWORD_ENV[db.engine]) };
}

/** Decrypt one secret of the service's environment. Callers audit before they use the value. */
export async function readSecretValue(
	db: DbOrTx,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	name: string,
): Promise<string> {
	const row = found(
		await scoped(db, organizationId).selectOne(
			secret,
			and(eq(secret.environmentId, environmentId), eq(secret.name, name)),
		),
		"Secret",
	);
	try {
		return keyring.decrypt(row.value, secretValueAad(row.id));
	} catch (e) {
		log.error({ err: e, secretId: row.id }, "secret decryption failed");
		throw new AppError("INTERNAL", "The secret could not be decrypted");
	}
}

export async function loadDatabase(ctx: Pick<OrgContext, "repo">, id: string): Promise<ServiceRow> {
	const row = found(await ctx.repo.selectOne(service, eq(service.id, id)), "Database");
	describeDatabase(row);
	return row;
}

/* ----------------------------------------------------------------- status */

export type DatabaseStatus = "not_deployed" | "deploying" | "running" | "failed" | "stopped";

/**
 * What the control plane knows: the latest deployment's outcome and the desired state. It does not
 * probe the node; a database that crashed after a successful deployment still reads "running"
 * until the next heartbeat-driven status feature lands.
 */
function statusOf(desiredState: string, latest: DeploymentStatus | null): DatabaseStatus {
	if (desiredState === "stopped") return "stopped";
	if (!latest) return "not_deployed";
	if (latest === "succeeded" || latest === "rolled_back") return "running";
	if (latest === "failed" || latest === "cancelled") return "failed";
	return "deploying";
}

/* ----------------------------------------------------------------- create */

/** Other services of the same environment reach a database by its service name. */
function connectionHost(name: string, engine: DatabaseEngine): { host: string; port: number } {
	return { host: name, port: databaseCatalog[engine].port };
}

/**
 * The user a client logs in as. Redis has ACL users and none of them is the generated `app` name: the password
 * belongs to the `default` user, so that is what a URL, a link and the connection panel must say.
 */
const REDIS_USER = "default";
function connectionUser(db: DatabaseDescriptor): string {
	return db.engine === "redis" ? REDIS_USER : db.username;
}

export const MASK = "********";

/** The URL a client uses. `address` defaults to the in-environment name and port; external access passes the node's. */
export function connectionString(
	row: ServiceRow,
	password: string,
	address?: { host: string; port: number },
): string {
	const db = describeDatabase(row);
	const { host, port } = address ?? connectionHost(row.name, db.engine);
	const user = encodeURIComponent(connectionUser(db));
	const pass = password === MASK ? MASK : encodeURIComponent(password);
	switch (db.engine) {
		case "postgres":
			return `postgresql://${user}:${pass}@${host}:${port}/${db.databaseName}`;
		case "mysql":
		case "mariadb":
			return `mysql://${user}:${pass}@${host}:${port}/${db.databaseName}`;
		case "mongo":
			return `mongodb://${user}:${pass}@${host}:${port}/${db.databaseName}?authSource=admin`;
		case "redis":
			return `redis://${user}:${pass}@${host}:${port}`;
	}
}

export type CreatedDatabase = {
	id: string;
	name: string;
	environmentId: string;
	engine: DatabaseEngine;
	version: string;
	host: string;
	port: number;
	/** Names of the generated secrets; their values are only available through `revealConnection`. */
	secretNames: string[];
	deploymentId: string | null;
	/** Set when the service was created but the deployment could not be queued; deploy it again from the service. */
	deployError: string | null;
};

const identifierFrom = (name: string): string => {
	const base = name.replace(/-/g, "_");
	return /^[A-Za-z_]/.test(base) ? base : `db_${base}`;
};

export async function createDatabase(
	ctx: OrgContext,
	input: DatabaseCreateInput,
): Promise<CreatedDatabase> {
	if (!ctx.perms.has("secret:create")) {
		throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
	const env = found(
		await ctx.repo.selectOne(environment, eq(environment.id, input.environmentId)),
		"Environment",
	);
	const preset = SIZE_PRESETS[input.size];
	const built = buildDatabaseSpec({
		engine: input.engine,
		version: input.version ?? databaseCatalog[input.engine].defaultVersion,
		nodeId: input.nodeId,
		databaseName: input.databaseName ?? identifierFrom(input.name),
		username: input.username ?? "app",
		volumeGiB: input.volumeGiB ?? preset.volumeGiB,
		memoryMiB: input.memoryMiB ?? databaseMemoryMiB(input.engine, preset.memoryMiB),
		secretPrefix: input.name,
	});
	const secrets = built.secretNames.map((name) => ({ name, value: generatePassword() }));

	let created: ProvisionedService;
	try {
		created = await ctx.withTx(async (tx, repo) => {
			await insertSecrets(ctx, repo, env.id, secrets);
			return provisionService(ctx, tx, repo, {
				environmentId: env.id,
				name: input.name,
				spec: built.spec,
				note: `Created ${databaseCatalog[input.engine].label} ${built.spec.database?.version ?? ""}`.trim(),
			});
		});
	} catch (e) {
		await recordPolicyViolation(ctx, "database.create", input.name, e);
		throw e;
	}

	let deploymentId: string | null = null;
	let deployError: string | null = null;
	try {
		({ deploymentId } = await getDeployEngine().deploy({
			serviceId: created.id,
			trigger: { type: "manual", userId: ctx.user.id },
		}));
	} catch (e) {
		deployError = e instanceof AppError ? e.message : "The deployment could not be queued.";
		if (!(e instanceof AppError)) log.error({ err: e, serviceId: created.id }, "queueing failed");
	}
	const { host, port } = connectionHost(created.name, input.engine);
	return {
		id: created.id,
		name: created.name,
		environmentId: env.id,
		engine: input.engine,
		version: created.spec.database?.version ?? "",
		host,
		port,
		secretNames: secrets.map((s) => s.name),
		deploymentId,
		deployError,
	};
}

/* ------------------------------------------------------------- connection */

export type Connection = {
	id: string;
	name: string;
	engine: DatabaseEngine;
	host: string;
	port: number;
	username: string;
	databaseName: string;
	/** Reachable by name from other services of the same environment only (internal exposure). */
	scope: "environment";
	passwordSecret: string;
	connectionString: string;
};

function connectionOf(row: ServiceRow, password: string | null): Connection {
	const db = describeDatabase(row);
	const names = passwordSecretNames(row);
	const { host, port } = connectionHost(row.name, db.engine);
	return {
		id: row.id,
		name: row.name,
		engine: db.engine,
		host,
		port,
		username: connectionUser(db),
		databaseName: db.databaseName,
		scope: "environment",
		passwordSecret: names.password,
		connectionString: connectionString(row, password ?? MASK),
	};
}

export async function describeConnection(
	ctx: Pick<OrgContext, "repo">,
	id: string,
	password: string | null,
): Promise<{ row: ServiceRow; connection: Connection }> {
	const row = await loadDatabase(ctx, id);
	return { row, connection: connectionOf(row, password) };
}

/**
 * What a link injects, read on the server while a deployment runs. `sensitive` lists the values that carry the
 * password (the URL and the password itself) so the caller keeps them out of logs; the host, port, user and
 * database name are not secrets. The lookup is scoped to the organization and environment of the linking service.
 */
export type ResolvedDatabaseLinks = { env: Record<string, string>; sensitive: string[] };

const linkFailure = (name: string, why: string) =>
	new AppError("POLICY_VIOLATION", `Database link to ${name}: ${why}`);

export async function resolveDatabaseLinks(
	db: DbOrTx,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	links: readonly DatabaseLink[],
): Promise<ResolvedDatabaseLinks> {
	const out: ResolvedDatabaseLinks = { env: {}, sensitive: [] };
	const repo = scoped(db, organizationId);
	const connections = new Map<string, { connection: Connection; password: string }>();
	for (const name of new Set(links.map((l) => l.service))) {
		const row = await repo.selectOne(
			service,
			and(eq(service.environmentId, environmentId), eq(service.name, name)),
		);
		if (!row) throw linkFailure(name, "no service with this name exists in this environment.");
		if (row.kind !== "database" || !row.spec.database) {
			throw linkFailure(name, "this service is not a managed database.");
		}
		let passwordSecret: string;
		try {
			passwordSecret = passwordSecretNames(row).password;
		} catch {
			throw linkFailure(name, "the database has no password secret.");
		}
		const deployed = await db
			.select({ id: deployment.id })
			.from(deployment)
			.where(
				and(
					eq(deployment.organizationId, organizationId),
					eq(deployment.serviceId, row.id),
					eq(deployment.status, "succeeded"),
				),
			)
			.limit(1);
		if (deployed.length === 0) {
			throw linkFailure(name, "the database has not been deployed yet. Deploy it first.");
		}
		let password: string;
		try {
			password = await readSecretValue(db, keyring, organizationId, environmentId, passwordSecret);
		} catch {
			throw linkFailure(name, `its password secret ${passwordSecret} could not be read.`);
		}
		connections.set(name, { connection: connectionOf(row, password), password });
	}
	for (const link of links) {
		const entry = connections.get(link.service);
		if (!entry) continue;
		const { connection, password } = entry;
		const value = {
			url: connection.connectionString,
			host: connection.host,
			port: String(connection.port),
			username: connection.username,
			password,
			database: connection.engine === "redis" ? "0" : connection.databaseName,
		}[link.part];
		out.env[link.env] = value;
		if (link.part === "url" || link.part === "password") out.sensitive.push(value);
	}
	return out;
}

/** Password and connection string in the clear. The audit entry is written before anything is decrypted. */
export async function revealConnection(ctx: OrgContext, id: string) {
	const { row, connection } = await describeConnection(ctx, id, null);
	const names = passwordSecretNames(row);
	await audit.record(ctx, {
		action: "secret.reveal",
		resourceType: "service",
		resourceId: row.id,
		resourceName: row.name,
		metadata: {
			purpose: "database.connection",
			secretNames: [names.password, ...(names.root ? [names.root] : [])],
		},
	});
	const read = (name: string) =>
		readSecretValue(ctx.deps.db, ctx.deps.keyring, ctx.org.orgId, row.environmentId, name);
	const password = await read(names.password);
	const rootPassword = names.root ? await read(names.root) : null;
	return {
		...connection,
		connectionString: connectionString(row, password),
		password,
		rootPassword,
	};
}

/* ------------------------------------------------------------------- list */

export async function listDatabases(
	ctx: OrgContext,
	input: PageInput & { environmentId?: string; projectId?: string },
) {
	const rows = await ctx.deps.db
		.select({
			s: service,
			environmentName: environment.name,
			projectId: project.id,
			projectName: project.name,
		})
		.from(service)
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.innerJoin(project, eq(project.id, environment.projectId))
		.where(
			ctx.repo.where(
				service,
				eq(service.kind, "database"),
				input.environmentId ? eq(service.environmentId, input.environmentId) : undefined,
				input.projectId ? eq(project.id, input.projectId) : undefined,
				keysetBefore(service.createdAt, service.id, input.cursor),
			),
		)
		.orderBy(desc(service.createdAt), desc(service.id))
		.limit(input.limit + 1);
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.s.createdAt, r.s.id));
	const ids = page.items.map((r) => r.s.id);

	const latestDeployments =
		ids.length === 0
			? []
			: await ctx.deps.db
					.selectDistinctOn([deployment.serviceId], {
						serviceId: deployment.serviceId,
						id: deployment.id,
						status: deployment.status,
						finishedAt: deployment.finishedAt,
					})
					.from(deployment)
					.where(
						and(eq(deployment.organizationId, ctx.org.orgId), inArray(deployment.serviceId, ids)),
					)
					.orderBy(deployment.serviceId, desc(deployment.createdAt));
	const latestBackups =
		ids.length === 0
			? []
			: await ctx.deps.db
					.selectDistinctOn([backupRun.serviceId], {
						serviceId: backupRun.serviceId,
						id: backupRun.id,
						status: backupRun.status,
						startedAt: backupRun.startedAt,
						finishedAt: backupRun.finishedAt,
						sizeBytes: backupRun.sizeBytes,
					})
					.from(backupRun)
					.where(
						and(eq(backupRun.organizationId, ctx.org.orgId), inArray(backupRun.serviceId, ids)),
					)
					.orderBy(backupRun.serviceId, desc(backupRun.startedAt));
	const lastGood =
		ids.length === 0
			? []
			: await ctx.deps.db
					.selectDistinctOn([backupRun.serviceId], {
						serviceId: backupRun.serviceId,
						finishedAt: backupRun.finishedAt,
					})
					.from(backupRun)
					.where(
						and(
							eq(backupRun.organizationId, ctx.org.orgId),
							inArray(backupRun.serviceId, ids),
							eq(backupRun.status, "succeeded"),
						),
					)
					.orderBy(backupRun.serviceId, desc(backupRun.startedAt));
	const deploymentOf = new Map(latestDeployments.map((d) => [d.serviceId, d]));
	const backupOf = new Map(latestBackups.map((b) => [b.serviceId, b]));
	const goodOf = new Map(lastGood.map((b) => [b.serviceId, b.finishedAt]));
	const updateOf = await imageUpdateViews(
		ctx.deps.db,
		ctx.org.orgId,
		page.items.map((r) => r.s),
	);
	const scanOf = await imageScanSummaries(
		ctx.deps.db,
		ctx.org.orgId,
		page.items.map((r) => r.s),
	);

	return {
		items: page.items.map((r) => {
			const db = describeDatabase(r.s);
			const dep = deploymentOf.get(r.s.id);
			const bak = backupOf.get(r.s.id);
			const good = goodOf.get(r.s.id);
			const { host, port } = connectionHost(r.s.name, db.engine);
			return {
				id: r.s.id,
				name: r.s.name,
				environmentId: r.s.environmentId,
				environmentName: r.environmentName,
				projectId: r.projectId,
				projectName: r.projectName,
				nodeId: r.s.nodeId,
				engine: db.engine,
				version: db.version,
				databaseName: db.databaseName,
				username: connectionUser(db),
				host,
				port,
				sizeGiB: r.s.spec.volumes[0]?.sizeGiB ?? null,
				memoryMiB: r.s.spec.resources.memoryMiB,
				desiredState: r.s.desiredState as "running" | "stopped",
				status: statusOf(r.s.desiredState, (dep?.status as DeploymentStatus | undefined) ?? null),
				latestDeployment: dep
					? {
							id: dep.id,
							status: dep.status as DeploymentStatus,
							finishedAt: dep.finishedAt ? iso(dep.finishedAt) : null,
						}
					: null,
				lastBackup: bak
					? {
							id: bak.id,
							status: bak.status as "running" | "succeeded" | "failed",
							startedAt: iso(bak.startedAt),
							finishedAt: bak.finishedAt ? iso(bak.finishedAt) : null,
							sizeBytes: bak.sizeBytes,
						}
					: null,
				lastSuccessfulBackupAt: good ? iso(good) : null,
				imageUpdate: updateOf.get(r.s.id) ?? null,
				imageScan: scanOf(r.s.id),
				createdAt: iso(r.s.createdAt),
			};
		}),
		nextCursor: page.nextCursor,
	};
}

/* ----------------------------------------------------------------- delete */

export async function deleteDatabase(ctx: OrgContext, input: DatabaseDeleteInput) {
	const row = await loadDatabase(ctx, input.id);
	if (input.purgeVolumes && input.confirm !== row.name) {
		throw new AppError(
			"BAD_REQUEST",
			"Purging the data is irreversible. Type the database name in `confirm` to proceed.",
		);
	}
	const active = await ctx.deps.db
		.select({ id: deployment.id })
		.from(deployment)
		.where(
			and(
				eq(deployment.serviceId, row.id),
				notInArray(deployment.status, [...DEPLOYMENT_TERMINAL]),
			),
		)
		.limit(1);
	if (active.length > 0) {
		throw new AppError("CONFLICT", "A deployment is in progress for this database");
	}

	let teardownError: string | null = null;
	try {
		await getDeployEngine().teardown(row.id, { purgeVolumes: input.purgeVolumes });
	} catch (e) {
		if (!input.force) throw e;
		teardownError = e instanceof AppError ? e.message : "The workload could not be removed.";
		log.warn({ serviceId: row.id, err: e }, "teardown failed; deleting the record anyway");
	}

	return ctx.withTx(async (tx, repo) => {
		let removedSecrets: string[] = [];
		if (input.purgeVolumes) {
			const names = row.spec.secretEnv.map((s) => s.secretName);
			const others = await tx
				.select({ spec: service.spec })
				.from(service)
				.where(
					and(
						eq(service.organizationId, ctx.org.orgId),
						eq(service.environmentId, row.environmentId),
						sql`${service.id} <> ${row.id}`,
					),
				);
			const stillUsed = new Set(others.flatMap((o) => o.spec.secretEnv.map((s) => s.secretName)));
			removedSecrets = names.filter((n) => !stillUsed.has(n));
			if (removedSecrets.length > 0) {
				await repo.remove(
					secret,
					eq(secret.environmentId, row.environmentId),
					inArray(secret.name, removedSecrets),
				);
			}
		}
		await repo.remove(service, eq(service.id, row.id));
		await audit.record(
			ctx,
			{
				action: "service.delete",
				resourceType: "service",
				resourceId: row.id,
				resourceName: row.name,
				metadata: {
					kind: "database",
					engine: describeDatabase(row).engine,
					purgeVolumes: input.purgeVolumes,
					force: input.force,
					removedSecrets,
					...(teardownError ? { teardownError } : {}),
				},
			},
			tx,
		);
		return { ok: true as const, removedSecrets, teardownError };
	});
}
