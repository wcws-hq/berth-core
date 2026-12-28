import {
	type CheckConfig,
	INCIDENT_IMPACTS,
	INCIDENT_KINDS,
	INCIDENT_STATUSES,
	type IncidentImpact,
	type IncidentKind,
	type IncidentStatus,
	UPTIME_CHECK_TYPES,
	UPTIME_STATES,
	UPTIME_VANTAGES,
	type UptimeCheckType,
	type UptimeState,
	type UptimeVantage,
} from "@wcws/shared";
import { sql } from "drizzle-orm";
import {
	bigserial,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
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

/** Runs in a row that decide a state change: failures, successes, slow answers and fast answers. */
export type CheckStreaks = { fail: number; ok: number; slow: number; fast: number };

export type IncidentUpdate = { at: string; status: IncidentStatus; message: string };

export type StatusPageComponent = { checkId: string; name: string };
export type StatusPageGroup = { id: string; name: string; components: StatusPageComponent[] };

export const uptimeCheck = pgTable(
	"uptime_check",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** The service this check was made for. It is what allows a node probe to reach that node's private network. */
		serviceId: text("service_id").references(() => service.id, { onDelete: "set null" }),
		/** The node a `node` vantage check runs on. */
		nodeId: text("node_id").references(() => node.id, { onDelete: "set null" }),
		name: text("name").notNull(),
		type: text("type").$type<UptimeCheckType>().notNull(),
		vantage: text("vantage").$type<UptimeVantage>().notNull().default("control-plane"),
		config: jsonb("config").$type<CheckConfig>().notNull(),
		intervalSec: integer("interval_sec").notNull().default(60),
		timeoutSec: integer("timeout_sec").notNull().default(10),
		/** Failed runs in a row, beyond the first, before the check is down. */
		retries: integer("retries").notNull().default(2),
		/** An answer slower than this counts as slow; enough slow answers in a row make the check degraded. Null: never. */
		latencyThresholdMs: integer("latency_threshold_ms"),
		tlsWarnDays: integer("tls_warn_days").notNull().default(14),
		tlsCriticalDays: integer("tls_critical_days").notNull().default(3),
		enabled: boolean("enabled").notNull().default(true),
		/** The confirmed state (hysteresis applied), not the last answer. */
		state: text("state").$type<UptimeState>().notNull().default("unknown"),
		streaks: jsonb("streaks")
			.$type<CheckStreaks>()
			.notNull()
			.default({ fail: 0, ok: 0, slow: 0, fast: 0 }),
		stateSince: tstz("state_since"),
		lastCheckedAt: tstz("last_checked_at"),
		lastLatencyMs: integer("last_latency_ms"),
		lastStatusCode: integer("last_status_code"),
		lastTlsDaysLeft: integer("last_tls_days_left"),
		/** Scrubbed reason of the last failed run. Shown to members of the organization, never on a public page. */
		lastError: text("last_error"),
		/** The certificate warning already sent for this certificate: `warning`, `critical` or `expired`. */
		certNotice: text("cert_notice"),
		nextRunAt: tstz("next_run_at").notNull().defaultNow(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("uptime_check_org_name_uq").on(t.organizationId, t.name),
		index("uptime_check_due_idx").on(t.enabled, t.nextRunAt),
		index("uptime_check_service_idx").on(t.serviceId),
		index("uptime_check_node_idx").on(t.nodeId),
		check("uptime_check_type_chk", inList("type", UPTIME_CHECK_TYPES)),
		check("uptime_check_vantage_chk", inList("vantage", UPTIME_VANTAGES)),
		check("uptime_check_state_chk", inList("state", UPTIME_STATES)),
		check("uptime_check_interval_chk", sql`${t.intervalSec} between 30 and 3600`),
		check("uptime_check_timeout_chk", sql`${t.timeoutSec} between 1 and 30`),
		check("uptime_check_retries_chk", sql`${t.retries} between 0 and 5`),
	],
);

/** One answer of one check. Kept 7 days; `uptime_hourly` keeps the long view. */
export const uptimeResult = pgTable(
	"uptime_result",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		checkId: text("check_id")
			.notNull()
			.references(() => uptimeCheck.id, { onDelete: "cascade" }),
		at: tstz("at").notNull().defaultNow(),
		/** The target answered as the check expects. */
		ok: boolean("ok").notNull(),
		/** The answer was right but slower than the check's threshold. */
		slow: boolean("slow").notNull().default(false),
		/** A maintenance window covered this answer: it is kept for history and left out of uptime. */
		maintenance: boolean("maintenance").notNull().default(false),
		latencyMs: integer("latency_ms").notNull().default(0),
		statusCode: integer("status_code"),
		error: text("error"),
		tlsDaysLeft: integer("tls_days_left"),
	},
	(t) => [
		index("uptime_result_check_at_idx").on(t.checkId, t.at),
		index("uptime_result_at_idx").on(t.at),
	],
);

/** Answers of one check in one hour, kept 400 days. Percentiles are per hour; counts add up exactly. */
export const uptimeHourly = pgTable(
	"uptime_hourly",
	{
		checkId: text("check_id")
			.notNull()
			.references(() => uptimeCheck.id, { onDelete: "cascade" }),
		hour: tstz("hour").notNull(),
		total: integer("total").notNull(),
		failed: integer("failed").notNull(),
		slow: integer("slow").notNull(),
		maintenance: integer("maintenance").notNull(),
		latencyP50Ms: integer("latency_p50_ms").notNull().default(0),
		latencyP95Ms: integer("latency_p95_ms").notNull().default(0),
	},
	(t) => [primaryKey({ columns: [t.checkId, t.hour] }), index("uptime_hourly_hour_idx").on(t.hour)],
);

/**
 * An outage or notice. `auto` incidents are opened and resolved by the state machine (one open per check); `manual`
 * ones are written by people, with a public message and updates. `checkIds` are the checks it affects.
 */
export const uptimeIncident = pgTable(
	"uptime_incident",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		kind: text("kind").$type<IncidentKind>().notNull(),
		status: text("status").$type<IncidentStatus>().notNull().default("investigating"),
		impact: text("impact").$type<IncidentImpact>().notNull().default("down"),
		/** The check an automatic incident is about. */
		checkId: text("check_id").references(() => uptimeCheck.id, { onDelete: "cascade" }),
		title: text("title").notNull(),
		message: text("message"),
		checkIds: text("check_ids").array().notNull().default(sql`'{}'::text[]`),
		/** Why an automatic incident opened (the scrubbed error of the run that confirmed it). Never public. */
		cause: text("cause"),
		updates: jsonb("updates").$type<IncidentUpdate[]>().notNull().default([]),
		startedAt: tstz("started_at").notNull().defaultNow(),
		resolvedAt: tstz("resolved_at"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		index("uptime_incident_org_started_idx").on(t.organizationId, t.startedAt),
		index("uptime_incident_check_ids_idx").using("gin", t.checkIds),
		uniqueIndex("uptime_incident_open_auto_uq")
			.on(t.checkId)
			.where(sql`kind = 'auto' and resolved_at is null`),
		check("uptime_incident_kind_chk", inList("kind", INCIDENT_KINDS)),
		check("uptime_incident_status_chk", inList("status", INCIDENT_STATUSES)),
		check("uptime_incident_impact_chk", inList("impact", INCIDENT_IMPACTS)),
	],
);

/** Planned work. Checks it names do not alert and are shown as under maintenance while it runs. */
export const uptimeMaintenance = pgTable(
	"uptime_maintenance",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		title: text("title").notNull(),
		message: text("message"),
		checkIds: text("check_ids").array().notNull().default(sql`'{}'::text[]`),
		startsAt: tstz("starts_at").notNull(),
		endsAt: tstz("ends_at").notNull(),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		index("uptime_maintenance_org_starts_idx").on(t.organizationId, t.startsAt),
		index("uptime_maintenance_ends_idx").on(t.endsAt),
		index("uptime_maintenance_check_ids_idx").using("gin", t.checkIds),
		check("uptime_maintenance_window_chk", sql`${t.endsAt} > ${t.startsAt}`),
	],
);

/** A public status page. Unpublished by default; only the checks in `groups` are ever shown. */
export const statusPage = pgTable(
	"status_page",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** The address: `/status/<slug>`. Unique across the instance. */
		slug: text("slug").notNull(),
		title: text("title").notNull(),
		description: text("description"),
		published: boolean("published").notNull().default(false),
		hideLatency: boolean("hide_latency").notNull().default(false),
		/** How many days of resolved incidents the page lists. */
		historyDays: integer("history_days").notNull().default(30),
		groups: jsonb("groups").$type<StatusPageGroup[]>().notNull().default([]),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("status_page_slug_uq").on(t.slug),
		index("status_page_org_idx").on(t.organizationId),
		check("status_page_slug_chk", sql`${t.slug} = lower(${t.slug})`),
		check("status_page_history_chk", sql`${t.historyDays} between 1 and 90`),
	],
);
