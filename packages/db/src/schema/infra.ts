import {
	DUMP_FORMATS,
	DUMP_STATUSES,
	type DumpFormat,
	type DumpStatus,
	IMPORT_STAGES,
	IMPORT_STATUSES,
	type ImportDumpSource,
	type ImportOptions,
	type ImportSafetyBackup,
	type ImportStage,
	type ImportStatus,
	type ImportVerification,
} from "@wcws/shared";
import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	real,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, envelope, tstz, updatedAt } from "./columns";
import { environment, node, service } from "./core";

const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

const userFk = (name: string) => text(name).references(() => user.id, { onDelete: "set null" });

export const secret = pgTable(
	"secret",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		environmentId: text("environment_id")
			.notNull()
			.references(() => environment.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		/** Envelope with AAD `secret.value:<id>`. */
		value: envelope("value").notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("secret_env_name_uq").on(t.environmentId, t.name),
		index("secret_org_idx").on(t.organizationId),
	],
);

export const registry = pgTable(
	"registry",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		host: text("host").notNull(),
		username: text("username").notNull(),
		/** Envelope with AAD `registry.password:<id>`. */
		password: envelope("password").notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("registry_org_name_uq").on(t.organizationId, t.name)],
);

/**
 * A GitHub App Berth created from a manifest. One app can be installed on several accounts; each
 * installation becomes one `git_provider` row.
 */
export const githubApp = pgTable(
	"github_app",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** GitHub's numeric app id, kept as text. It is the `iss` of the app JWT. */
		appId: text("app_id").notNull(),
		slug: text("slug").notNull(),
		name: text("name").notNull(),
		clientId: text("client_id").notNull(),
		htmlUrl: text("html_url").notNull(),
		/** Envelope with AAD `github_app.private_key:<id>`; signs the app JWT. */
		privateKey: envelope("private_key").notNull(),
		/** Envelope with AAD `github_app.client_secret:<id>`. */
		clientSecret: envelope("client_secret").notNull(),
		/** Envelope with AAD `github_app.webhook_secret:<id>`; verifies `/hooks/github-app/<id>` deliveries. */
		webhookSecret: envelope("webhook_secret").notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("github_app_org_app_uq").on(t.organizationId, t.appId)],
);

export const gitProvider = pgTable(
	"git_provider",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		kind: text("kind").notNull(),
		baseUrl: text("base_url"),
		username: text("username"),
		/** Envelope with AAD `git_provider.token:<id>`. Null for GitHub App providers. */
		token: envelope("token"),
		/** Envelope with AAD `git_provider.webhook_secret:<id>`; verifies webhook HMACs. App providers hold a copy of the app's secret. */
		webhookSecret: envelope("webhook_secret").notNull(),
		/**
		 * Set together with `installationId` for GitHub App providers. NO ACTION (not RESTRICT) so deleting an
		 * organization can still cascade through both tables; an app with providers is otherwise never deleted.
		 */
		githubAppId: text("github_app_id").references(() => githubApp.id, { onDelete: "no action" }),
		installationId: text("installation_id"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("git_provider_org_name_uq").on(t.organizationId, t.name),
		uniqueIndex("git_provider_app_installation_uq")
			.on(t.githubAppId, t.installationId)
			.where(sql`github_app_id is not null`),
		check(
			"git_provider_kind_chk",
			inList("kind", ["github", "gitlab", "gitea", "bitbucket", "generic"]),
		),
		check(
			"git_provider_auth_chk",
			sql.raw(
				"(token is not null and github_app_id is null and installation_id is null) or (token is null and github_app_id is not null and installation_id is not null)",
			),
		),
	],
);

export const domainCheck = pgTable(
	"domain_check",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		host: text("host").notNull(),
		status: text("status").notNull().default("pending"),
		details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
		error: text("error"),
		lastCheckedAt: tstz("last_checked_at"),
		createdAt: createdAt(),
	},
	(t) => [
		uniqueIndex("domain_check_service_host_uq").on(t.serviceId, t.host),
		index("domain_check_org_idx").on(t.organizationId),
		check("domain_check_status_chk", inList("status", ["pending", "ok", "failed"])),
	],
);

export const backupTarget = pgTable(
	"backup_target",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		kind: text("kind").notNull(),
		/** Non-secret destination settings: local `path`, or s3 `endpoint`, `bucket`, `region`, `prefix`. */
		config: jsonb("config").$type<Record<string, string>>().notNull().default({}),
		/** Envelope with AAD `backup_target.access_key:<id>`; empty-string plaintext for local targets. */
		accessKey: envelope("access_key").notNull(),
		/** Envelope with AAD `backup_target.secret_key:<id>`. */
		secretKey: envelope("secret_key").notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("backup_target_org_name_uq").on(t.organizationId, t.name),
		check("backup_target_kind_chk", inList("kind", ["local", "s3"])),
	],
);

export const backupSchedule = pgTable(
	"backup_schedule",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		targetId: text("target_id")
			.notNull()
			.references(() => backupTarget.id, { onDelete: "cascade" }),
		/** `database` dumps the service's database; `volume` archives one named volume of the service. */
		kind: text("kind").$type<"database" | "volume">().notNull().default("database"),
		/** The spec volume a `volume` schedule archives; null for databases. */
		volumeName: text("volume_name"),
		cron: text("cron").notNull(),
		retentionCount: integer("retention_count").notNull().default(7),
		/** Null means keep by count only. When set, backups older than this many days are also pruned. */
		retentionDays: integer("retention_days"),
		enabled: boolean("enabled").notNull().default(true),
		lastRunAt: tstz("last_run_at"),
		nextRunAt: tstz("next_run_at"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		index("backup_schedule_org_idx").on(t.organizationId),
		index("backup_schedule_due_idx").on(t.enabled, t.nextRunAt),
		check("backup_schedule_kind_chk", inList("kind", ["database", "volume"])),
		check(
			"backup_schedule_volume_chk",
			sql`(${t.kind} = 'volume') = (${t.volumeName} is not null)`,
		),
	],
);

export const backupRun = pgTable(
	"backup_run",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		scheduleId: text("schedule_id").references(() => backupSchedule.id, { onDelete: "set null" }),
		targetId: text("target_id").references(() => backupTarget.id, { onDelete: "set null" }),
		kind: text("kind").$type<"database" | "volume">().notNull().default("database"),
		/** The spec volume a `volume` run archived; null for databases. */
		volumeName: text("volume_name"),
		status: text("status").notNull().default("running"),
		trigger: text("trigger").notNull().default("manual"),
		/** Relative to the destination, as returned by the agent. */
		objectKey: text("object_key"),
		sizeBytes: bigint("size_bytes", { mode: "number" }),
		/** SHA-256 of the stored (encrypted) object, as the agent measured it while uploading. */
		sha256: text("sha256"),
		error: text("error"),
		startedAt: tstz("started_at").notNull().defaultNow(),
		finishedAt: tstz("finished_at"),
		/** Latest restore of this backup into its database: null when never restored. */
		restoreStatus: text("restore_status"),
		restoreError: text("restore_error"),
		restoreStartedAt: tstz("restore_started_at"),
		restoreFinishedAt: tstz("restore_finished_at"),
		createdBy: userFk("created_by"),
	},
	(t) => [
		index("backup_run_service_started_idx").on(t.serviceId, t.startedAt),
		index("backup_run_org_idx").on(t.organizationId),
		check("backup_run_status_chk", inList("status", ["running", "succeeded", "failed"])),
		check("backup_run_trigger_chk", inList("trigger", ["manual", "schedule"])),
		check("backup_run_kind_chk", inList("kind", ["database", "volume"])),
		check("backup_run_volume_chk", sql`(${t.kind} = 'volume') = (${t.volumeName} is not null)`),
		check(
			"backup_run_restore_status_chk",
			sql`${t.restoreStatus} is null or ${t.restoreStatus} in ('running', 'succeeded', 'failed')`,
		),
	],
);

/**
 * One import into a managed database, from another database server or from an uploaded dump file. The state lives
 * here so a page refresh or an API restart loses nothing. It never holds a credential: the source password travels to
 * the node in the job's environment only. A server import names the source host, port, database and version; a dump
 * import has `sourceDump` instead (the check constraint keeps the two apart). At most one import runs per target
 * database (the partial unique index).
 */
export const databaseImport = pgTable(
	"database_import",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** The target: a managed database service. */
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		status: text("status").$type<ImportStatus>().notNull().default("running"),
		stage: text("stage").$type<ImportStage>().notNull().default("starting"),
		sourceEngine: text("source_engine").notNull(),
		sourceVersion: text("source_version"),
		sourceHost: text("source_host"),
		sourcePort: integer("source_port"),
		sourceDatabase: text("source_database"),
		sourceDump: jsonb("source_dump").$type<ImportDumpSource>(),
		options: jsonb("options").$type<ImportOptions>().notNull(),
		safetyBackup: jsonb("safety_backup").$type<ImportSafetyBackup>(),
		verification: jsonb("verification").$type<ImportVerification>(),
		error: text("error"),
		startedAt: tstz("started_at").notNull().defaultNow(),
		finishedAt: tstz("finished_at"),
		createdBy: userFk("created_by"),
	},
	(t) => [
		index("database_import_service_started_idx").on(t.serviceId, t.startedAt),
		index("database_import_org_idx").on(t.organizationId),
		uniqueIndex("database_import_one_running_per_database")
			.on(t.serviceId)
			.where(sql`status = 'running'`),
		check("database_import_status_chk", inList("status", IMPORT_STATUSES)),
		check("database_import_stage_chk", inList("stage", IMPORT_STAGES)),
		check(
			"database_import_source_chk",
			sql`(${t.sourceDump} is null and ${t.sourceHost} is not null and ${t.sourcePort} is not null and ${t.sourceDatabase} is not null and ${t.sourceVersion} is not null) or (${t.sourceDump} is not null and ${t.sourceHost} is null and ${t.sourcePort} is null and ${t.sourceDatabase} is null and ${t.sourceVersion} is null)`,
		),
	],
);

/**
 * A dump file uploaded for one managed database, in parts, with a token that only allows adding parts to this row.
 * The bytes live on the control plane's disk under the row's id. A database has at most one dump at a time. Only the
 * hash of the token is stored. The grant columns are the short-lived permission for the database's node to download
 * the file for one import: the grant id is the secret in the download URL, and the gateway still requires the node's
 * mTLS identity to match `grantNodeId`.
 */
export const databaseDump = pgTable(
	"database_dump",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** The target: a managed database service. */
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		status: text("status").$type<DumpStatus>().notNull().default("uploading"),
		tokenHash: text("token_hash").notNull(),
		/** Bytes received so far; the size of the file once the dump is ready. */
		sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
		sha256: text("sha256"),
		format: text("format").$type<DumpFormat>(),
		/** File name the uploader sent, for display only (never used as a path). */
		filename: text("filename"),
		/** While uploading: when the token stops accepting parts. Once ready: when the cleanup job removes the dump. */
		expiresAt: tstz("expires_at").notNull(),
		grantId: text("grant_id"),
		grantNodeId: text("grant_node_id").references(() => node.id, { onDelete: "set null" }),
		grantExpiresAt: tstz("grant_expires_at"),
		grantDownloads: integer("grant_downloads").notNull().default(0),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
	},
	(t) => [
		uniqueIndex("database_dump_one_per_database").on(t.serviceId),
		uniqueIndex("database_dump_grant_idx").on(t.grantId),
		index("database_dump_org_idx").on(t.organizationId),
		index("database_dump_expires_idx").on(t.expiresAt),
		check("database_dump_status_chk", inList("status", DUMP_STATUSES)),
		check(
			"database_dump_format_chk",
			sql.raw(`format is null or format in (${DUMP_FORMATS.map((f) => `'${f}'`).join(", ")})`),
		),
		check(
			"database_dump_ready_chk",
			sql`${t.status} <> 'ready' or (${t.sha256} is not null and ${t.format} is not null and ${t.sizeBytes} > 0)`,
		),
	],
);

export const databaseImportLog = pgTable(
	"database_import_log",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		organizationId: orgFk(),
		importId: text("import_id")
			.notNull()
			.references(() => databaseImport.id, { onDelete: "cascade" }),
		ts: tstz("ts").notNull().defaultNow(),
		line: text("line").notNull(),
	},
	(t) => [
		index("database_import_log_import_idx").on(t.importId, t.id),
		// Retention deletes by age without knowing the import.
		index("database_import_log_ts_idx").on(t.ts),
	],
);

export const metricSample = pgTable(
	"metric_sample",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		organizationId: orgFk(),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "cascade" }),
		/** Null for whole-node samples. */
		serviceId: text("service_id").references(() => service.id, { onDelete: "cascade" }),
		ts: tstz("ts").notNull(),
		cpuPercent: real("cpu_percent"),
		memoryBytes: bigint("memory_bytes", { mode: "number" }),
		memoryLimitBytes: bigint("memory_limit_bytes", { mode: "number" }),
		netRxBytes: bigint("net_rx_bytes", { mode: "number" }),
		netTxBytes: bigint("net_tx_bytes", { mode: "number" }),
		diskBytes: bigint("disk_bytes", { mode: "number" }),
	},
	(t) => [
		index("metric_sample_node_ts_idx").on(t.nodeId, t.ts),
		index("metric_sample_service_ts_idx").on(t.serviceId, t.ts),
		index("metric_sample_org_ts_idx").on(t.organizationId, t.ts),
		index("metric_sample_ts_idx").on(t.ts),
	],
);

export const webhookDelivery = pgTable(
	"webhook_delivery",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		gitProviderId: text("git_provider_id")
			.notNull()
			.references(() => gitProvider.id, { onDelete: "cascade" }),
		/** Provider-supplied delivery id; the unique index makes webhook handling idempotent. */
		deliveryId: text("delivery_id").notNull(),
		event: text("event").notNull(),
		status: text("status").notNull().default("received"),
		payloadHash: text("payload_hash").notNull(),
		error: text("error"),
		receivedAt: tstz("received_at").notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("webhook_delivery_provider_delivery_uq").on(t.gitProviderId, t.deliveryId),
		index("webhook_delivery_org_idx").on(t.organizationId),
		index("webhook_delivery_received_idx").on(t.receivedAt),
		check(
			"webhook_delivery_status_chk",
			inList("status", ["received", "processed", "ignored", "failed"]),
		),
	],
);
