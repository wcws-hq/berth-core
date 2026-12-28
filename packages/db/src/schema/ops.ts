import type {
	SeverityCounts,
	StoredPruneTargets,
	UploadFormat,
	UploadSummary,
	VulnFinding,
} from "@wcws/shared";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, tstz, updatedAt } from "./columns";
import { node, service } from "./core";

const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

const userFk = (name: string) => text(name).references(() => user.id, { onDelete: "set null" });

export const CLEANUP_RUN_STATUSES = ["running", "succeeded", "failed", "skipped"] as const;
export type CleanupRunStatus = (typeof CLEANUP_RUN_STATUSES)[number];
export const CLEANUP_RUN_TRIGGERS = ["schedule", "manual"] as const;
export type CleanupRunTrigger = (typeof CLEANUP_RUN_TRIGGERS)[number];

/** What a finished cleanup removed, kept with the run so the history says more than "succeeded". */
export type CleanupSummary = {
	images: number;
	containers: number;
	volumes: number;
	buildCacheRecords: number;
	failed: number;
	/** True when the run's freed bytes were measured on the disk rather than estimated. Missing on older runs. */
	measured?: boolean;
	/** Why the freed space could not be measured, for a run whose `measured` is false. */
	measuredNote?: string;
};

/** One automatic cleanup per node: a UTC cron, the targets it prunes and whether it runs. */
export const nodeCleanupSchedule = pgTable(
	"node_cleanup_schedule",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "cascade" }),
		cron: text("cron").notNull(),
		targets: jsonb("targets").$type<StoredPruneTargets>().notNull(),
		enabled: boolean("enabled").notNull().default(true),
		lastRunAt: tstz("last_run_at"),
		nextRunAt: tstz("next_run_at"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("node_cleanup_schedule_node_uq").on(t.nodeId),
		index("node_cleanup_schedule_org_idx").on(t.organizationId),
		index("node_cleanup_schedule_due_idx").on(t.enabled, t.nextRunAt),
	],
);

export const nodeCleanupRun = pgTable(
	"node_cleanup_run",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "cascade" }),
		scheduleId: text("schedule_id").references(() => nodeCleanupSchedule.id, {
			onDelete: "set null",
		}),
		status: text("status").$type<CleanupRunStatus>().notNull().default("running"),
		trigger: text("trigger").$type<CleanupRunTrigger>().notNull().default("schedule"),
		targets: jsonb("targets").$type<StoredPruneTargets>().notNull(),
		reclaimedBytes: bigint("reclaimed_bytes", { mode: "number" }),
		summary: jsonb("summary").$type<CleanupSummary | null>(),
		/** Why a run failed or was skipped. */
		error: text("error"),
		startedAt: tstz("started_at").notNull().defaultNow(),
		finishedAt: tstz("finished_at"),
		createdBy: userFk("created_by"),
	},
	(t) => [
		index("node_cleanup_run_node_started_idx").on(t.nodeId, t.startedAt),
		index("node_cleanup_run_org_started_idx").on(t.organizationId, t.startedAt),
		check("node_cleanup_run_status_chk", inList("status", CLEANUP_RUN_STATUSES)),
		check("node_cleanup_run_trigger_chk", inList("trigger", CLEANUP_RUN_TRIGGERS)),
	],
);

/**
 * An uploaded source archive. The bytes live in `<data>/uploads/<id>.bin`; this row is what authorizes
 * and describes them. A replacement upload is a new row, so revisions keep pointing at what they built from.
 */
export const upload = pgTable(
	"upload",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		sha256: text("sha256").notNull(),
		sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
		format: text("format").$type<UploadFormat>().notNull(),
		entries: integer("entries").notNull(),
		/** File name the browser sent, for display only (never used as a path). */
		filename: text("filename"),
		summary: jsonb("summary").$type<Pick<UploadSummary, "preview" | "detected">>().notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
	},
	(t) => [
		index("upload_org_created_idx").on(t.organizationId, t.createdAt),
		index("upload_sha_idx").on(t.sha256),
		check("upload_format_chk", inList("format", ["zip", "tar.gz"])),
		check("upload_size_chk", sql`${t.sizeBytes} > 0`),
	],
);

/**
 * Short-lived permission for one node to download one upload for one build. The id is the secret in the
 * download URL; the gateway still requires the node's mTLS identity to match `nodeId`.
 */
export const uploadGrant = pgTable(
	"upload_grant",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		uploadId: text("upload_id")
			.notNull()
			.references(() => upload.id, { onDelete: "cascade" }),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "cascade" }),
		/** The deployment the build belongs to, for the audit trail. */
		deploymentId: text("deployment_id"),
		expiresAt: tstz("expires_at").notNull(),
		downloads: integer("downloads").notNull().default(0),
		createdAt: createdAt(),
	},
	(t) => [
		index("upload_grant_upload_idx").on(t.uploadId),
		index("upload_grant_expires_idx").on(t.expiresAt),
	],
);

/**
 * "Clear logs" markers. Docker's own log file cannot be erased from here, so a clear is a time: lines older than
 * `clearedAt` are not asked for. One row per service (`containerId` null, every container) and one per container
 * that was cleared on its own; clearing again moves the time forward.
 */
export const serviceLogClear = pgTable(
	"service_log_clear",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		containerId: text("container_id"),
		clearedAt: tstz("cleared_at").notNull().defaultNow(),
		clearedBy: userFk("cleared_by"),
	},
	(t) => [
		uniqueIndex("service_log_clear_target_uq").on(
			t.organizationId,
			t.serviceId,
			sql`coalesce(${t.containerId}, '')`,
		),
		index("service_log_clear_service_idx").on(t.serviceId),
	],
);

export const IMAGE_CHECK_STATUSES = ["current", "available", "unknown", "failed"] as const;
export type ImageCheckStatus = (typeof IMAGE_CHECK_STATUSES)[number];

/**
 * The latest image update check of a service that runs a prebuilt image: whether the registry served a different image
 * for the tag than the node ran, at `checkedAt`. One row per service, replaced by every check. `image` is the reference
 * the check was made for; a row whose image is not the service's current one is stale and shown as never checked.
 */
export const serviceImageCheck = pgTable(
	"service_image_check",
	{
		serviceId: text("service_id")
			.primaryKey()
			.references(() => service.id, { onDelete: "cascade" }),
		organizationId: orgFk(),
		image: text("image").notNull(),
		status: text("status").$type<ImageCheckStatus>().notNull(),
		/** GitHub releases page derived from the image's source label; never fetched. */
		releaseNotesUrl: text("release_notes_url"),
		/** Why the check could not compare, for `unknown` and `failed`. */
		message: text("message"),
		checkedAt: tstz("checked_at").notNull(),
	},
	(t) => [
		index("service_image_check_org_idx").on(t.organizationId),
		index("service_image_check_checked_idx").on(t.checkedAt),
		check("service_image_check_status_chk", inList("status", IMAGE_CHECK_STATUSES)),
	],
);

export const IMAGE_SCAN_STATUSES = ["running", "clean", "found", "failed"] as const;
export type ImageScanStatus = (typeof IMAGE_SCAN_STATUSES)[number];

/**
 * The latest vulnerability scan of a service's image. One row per service, replaced by every scan. A row is `running`
 * from `startedAt` until the scan ends (a row that stays running past the scan's time limit was cut off by a restart and
 * reads as failed). `image` is what was scanned; a row for another image than the service's current one is shown as
 * never scanned. `stale` is set by a deployment after the scan, which may have changed the image.
 */
export const serviceImageScan = pgTable(
	"service_image_scan",
	{
		serviceId: text("service_id")
			.primaryKey()
			.references(() => service.id, { onDelete: "cascade" }),
		organizationId: orgFk(),
		image: text("image").notNull(),
		status: text("status").$type<ImageScanStatus>().notNull(),
		/** Counts per severity over every finding, and the part with a published fix. Null until a scan succeeded. */
		counts: jsonb("counts").$type<SeverityCounts>(),
		fixable: jsonb("fixable").$type<SeverityCounts>(),
		/** The most severe findings, at most `VULN_FINDINGS_MAX`. */
		findings: jsonb("findings").$type<VulnFinding[]>(),
		/** When the scanner's vulnerability database was built. */
		dbUpdatedAt: tstz("db_updated_at"),
		message: text("message"),
		stale: boolean("stale").notNull().default(false),
		startedAt: tstz("started_at").notNull(),
		/** When the scan ended, with either outcome. Null while it runs. */
		finishedAt: tstz("finished_at"),
	},
	(t) => [
		index("service_image_scan_org_idx").on(t.organizationId),
		index("service_image_scan_finished_idx").on(t.finishedAt),
		check("service_image_scan_status_chk", inList("status", IMAGE_SCAN_STATUSES)),
	],
);
