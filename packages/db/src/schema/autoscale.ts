import { sql } from "drizzle-orm";
import { bigserial, check, index, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { tstz } from "./columns";
import { service } from "./core";

export const AUTOSCALE_STATES = ["awake", "asleep"] as const;
export type AutoscaleState = (typeof AUTOSCALE_STATES)[number];

/** Who made a decision: the control loop, a person, the node's waker or a deployment. */
export const AUTOSCALE_TRIGGERS = ["auto", "manual", "waker", "deploy"] as const;
export type AutoscaleTrigger = (typeof AUTOSCALE_TRIGGERS)[number];

export const AUTOSCALE_ACTIONS = [
	"scale_up",
	"scale_down",
	"sleep",
	"wake",
	"reset",
	"failed",
] as const;
export type AutoscaleAction = (typeof AUTOSCALE_ACTIONS)[number];

/** The numbers a decision was made from. A signal the service has no target for, or that was missing, is null. */
export type AutoscaleSignals = {
	cpuPercent: number | null;
	memoryPercent: number | null;
	requestsPerReplicaPerSec: number | null;
	/** Replicas that were ready when the signals were read. */
	readyReplicas: number;
	/** What each signal alone asked for. */
	wanted: { cpu: number | null; memory: number | null; requests: number | null };
	/** Minutes since the last real request, when sleep was considered. */
	idleMinutes: number | null;
};

const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

/**
 * What the autoscale loop remembers about one service between ticks and restarts: whether it sleeps, the replica
 * count the loop last set, and the clocks the cooldowns run on. One row per service that autoscales or can sleep.
 */
export const autoscaleState = pgTable(
	"autoscale_state",
	{
		serviceId: text("service_id")
			.primaryKey()
			.references(() => service.id, { onDelete: "cascade" }),
		organizationId: orgFk(),
		state: text("state").$type<AutoscaleState>().notNull().default("awake"),
		/** Replicas the loop (or the last deploy) set; what a redeploy starts from in auto mode. */
		currentReplicas: integer("current_replicas").notNull().default(1),
		/** `spec.replicas` as of the last reset: a different value in the spec is a manual change of the initial count. */
		specReplicas: integer("spec_replicas").notNull().default(1),
		lastScaleUpAt: tstz("last_scale_up_at"),
		lastScaleDownAt: tstz("last_scale_down_at"),
		asleepSince: tstz("asleep_since"),
		/** After a failed scale the loop leaves the service alone until this time. */
		retryAfter: tstz("retry_after"),
		/** A manual change pauses the loop until this time. */
		holdUntil: tstz("hold_until"),
		lastError: text("last_error"),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
	},
	(t) => [
		index("autoscale_state_org_idx").on(t.organizationId),
		check("autoscale_state_state_chk", inList("state", AUTOSCALE_STATES)),
		check(
			"autoscale_state_replicas_chk",
			sql`${t.currentReplicas} >= 0 and ${t.specReplicas} >= 0`,
		),
	],
);

/**
 * Every decision of the loop and every manual or waker change, with the numbers behind it. Bounded: the loop keeps
 * the newest rows of each service and nothing older than the retention window.
 */
export const autoscaleDecision = pgTable(
	"autoscale_decision",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		ts: tstz("ts").notNull().defaultNow(),
		trigger: text("trigger").$type<AutoscaleTrigger>().notNull(),
		action: text("action").$type<AutoscaleAction>().notNull(),
		fromReplicas: integer("from_replicas").notNull(),
		toReplicas: integer("to_replicas").notNull(),
		reason: text("reason").notNull(),
		signals: jsonb("signals").$type<AutoscaleSignals>(),
	},
	(t) => [
		index("autoscale_decision_service_ts_idx").on(t.serviceId, t.ts),
		index("autoscale_decision_org_ts_idx").on(t.organizationId, t.ts),
		check("autoscale_decision_trigger_chk", inList("trigger", AUTOSCALE_TRIGGERS)),
		check("autoscale_decision_action_chk", inList("action", AUTOSCALE_ACTIONS)),
	],
);
