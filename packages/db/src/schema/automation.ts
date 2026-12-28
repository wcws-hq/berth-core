import {
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_DELIVERY_STATUSES,
	type NotificationChannelKind,
	type NotificationDeliveryStatus,
	type NotificationEvent,
} from "@wcws/shared";
import { sql } from "drizzle-orm";
import {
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
import { createdAt, envelope, tstz, updatedAt } from "./columns";
import { service } from "./core";

const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

const userFk = (name: string) => text(name).references(() => user.id, { onDelete: "set null" });

export const SCHEDULE_RUN_STATUSES = ["running", "succeeded", "failed", "skipped"] as const;
export type ScheduleRunStatus = (typeof SCHEDULE_RUN_STATUSES)[number];
export const SCHEDULE_RUN_TRIGGERS = ["schedule", "manual"] as const;
export type ScheduleRunTrigger = (typeof SCHEDULE_RUN_TRIGGERS)[number];

/** Which services a rule is about. Both lists empty means every service of the organization. */
export type RuleScope = { projectIds: string[]; serviceIds: string[] };

/** Per-rule limits for the `node.resource_threshold` event. A null percentage is not watched. */
export type RuleThresholds = {
	cpuPercent: number | null;
	memoryPercent: number | null;
	diskPercent: number | null;
	/** How long a metric must stay over its limit before the event fires. */
	minutes: number;
};

/** Message stored with a delivery: plain text only, never a secret. */
export type DeliveryMessage = {
	title: string;
	text: string;
	link: string | null;
	/** The same facts as `text`, structured (service, project, status ...), for the webhook body. */
	fields: Record<string, string>;
};

export const notificationChannel = pgTable(
	"notification_channel",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		kind: text("kind").$type<NotificationChannelKind>().notNull(),
		/**
		 * Non-secret settings of the provider (chat id, SMTP host and port, sender, ntfy topic ...) plus
		 * `boundHost`: the host:port the stored credentials were created for. Credentials are never sent elsewhere.
		 */
		config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
		/** Envelope with AAD `notification_channel.secret:<id>`; a JSON object with the provider's credentials. */
		secret: envelope("secret").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("notification_channel_org_name_uq").on(t.organizationId, t.name),
		check("notification_channel_kind_chk", inList("kind", NOTIFICATION_CHANNEL_KINDS)),
	],
);

export const notificationRule = pgTable(
	"notification_rule",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		channelId: text("channel_id")
			.notNull()
			.references(() => notificationChannel.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		events: jsonb("events").$type<NotificationEvent[]>().notNull().default([]),
		scope: jsonb("scope").$type<RuleScope>().notNull().default({ projectIds: [], serviceIds: [] }),
		thresholds: jsonb("thresholds").$type<RuleThresholds | null>(),
		enabled: boolean("enabled").notNull().default(true),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		index("notification_rule_org_idx").on(t.organizationId),
		index("notification_rule_channel_idx").on(t.channelId),
	],
);

export const notificationDelivery = pgTable(
	"notification_delivery",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		channelId: text("channel_id")
			.notNull()
			.references(() => notificationChannel.id, { onDelete: "cascade" }),
		ruleId: text("rule_id").references(() => notificationRule.id, { onDelete: "set null" }),
		event: text("event").notNull(),
		message: jsonb("message").$type<DeliveryMessage>().notNull(),
		status: text("status").$type<NotificationDeliveryStatus>().notNull().default("pending"),
		attempts: integer("attempts").notNull().default(0),
		/** Scrubbed text of the latest failure; null while nothing has failed. */
		lastError: text("last_error"),
		isTest: boolean("is_test").notNull().default(false),
		/** Same key within the dedupe window on the same channel means the event is dropped. */
		dedupeKey: text("dedupe_key"),
		nextAttemptAt: tstz("next_attempt_at").notNull().defaultNow(),
		lockedAt: tstz("locked_at"),
		lastAttemptAt: tstz("last_attempt_at"),
		deliveredAt: tstz("delivered_at"),
		createdAt: createdAt(),
	},
	(t) => [
		index("notification_delivery_due_idx").on(t.status, t.nextAttemptAt),
		index("notification_delivery_channel_created_idx").on(t.channelId, t.createdAt),
		index("notification_delivery_org_created_idx").on(t.organizationId, t.createdAt),
		index("notification_delivery_dedupe_idx").on(t.channelId, t.dedupeKey, t.createdAt),
		index("notification_delivery_created_idx").on(t.createdAt),
		check("notification_delivery_status_chk", inList("status", NOTIFICATION_DELIVERY_STATUSES)),
	],
);

export const schedule = pgTable(
	"schedule",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		/** Five-field cron, evaluated in UTC. */
		cron: text("cron").notNull(),
		/** What the user typed, run as `/bin/sh -c <text>` inside the workload. Null when `commandArgv` is set. */
		commandText: text("command_text"),
		/** Argument vector run directly inside the workload. Null when `commandText` is set. */
		commandArgv: jsonb("command_argv").$type<string[] | null>(),
		timeoutSec: integer("timeout_sec").notNull().default(300),
		enabled: boolean("enabled").notNull().default(true),
		lastRunAt: tstz("last_run_at"),
		nextRunAt: tstz("next_run_at"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("schedule_service_name_uq").on(t.serviceId, t.name),
		index("schedule_org_idx").on(t.organizationId),
		index("schedule_due_idx").on(t.enabled, t.nextRunAt),
		check(
			"schedule_command_chk",
			sql`(${t.commandText} is not null and ${t.commandArgv} is null) or (${t.commandText} is null and ${t.commandArgv} is not null)`,
		),
		check("schedule_timeout_chk", sql`${t.timeoutSec} between 1 and 3600`),
	],
);

export const scheduleRun = pgTable(
	"schedule_run",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		scheduleId: text("schedule_id")
			.notNull()
			.references(() => schedule.id, { onDelete: "cascade" }),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		status: text("status").$type<ScheduleRunStatus>().notNull().default("running"),
		trigger: text("trigger").$type<ScheduleRunTrigger>().notNull().default("schedule"),
		/** The cron firing this run answers (null for manual runs). */
		scheduledFor: tstz("scheduled_for"),
		exitCode: integer("exit_code"),
		durationMs: integer("duration_ms"),
		/** End of the command's output, scrubbed, at most 64 KiB. */
		outputTail: text("output_tail"),
		outputTruncated: boolean("output_truncated").notNull().default(false),
		/** Why a run failed or was skipped. */
		error: text("error"),
		startedAt: tstz("started_at").notNull().defaultNow(),
		finishedAt: tstz("finished_at"),
		createdBy: userFk("created_by"),
	},
	(t) => [
		index("schedule_run_schedule_started_idx").on(t.scheduleId, t.startedAt),
		index("schedule_run_service_started_idx").on(t.serviceId, t.startedAt),
		index("schedule_run_org_started_idx").on(t.organizationId, t.startedAt),
		check("schedule_run_status_chk", inList("status", SCHEDULE_RUN_STATUSES)),
		check("schedule_run_trigger_chk", inList("trigger", SCHEDULE_RUN_TRIGGERS)),
	],
);
