import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	check,
	index,
	integer,
	pgTable,
	primaryKey,
	real,
	text,
} from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { tstz } from "./columns";
import { node, service } from "./core";

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

/**
 * Requests of one service in one minute, from the edge proxy's access log. Counters are added to as batches
 * arrive; the latency histogram (one counter per bucket, bounds in the API's `requests` module) is what the
 * median and the 95th percentile are read from, because percentiles of percentiles are meaningless. Kept 7 days.
 */
export const requestMinute = pgTable(
	"request_minute",
	{
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		/** Start of the minute. */
		minute: tstz("minute").notNull(),
		total: integer("total").notNull().default(0),
		status2xx: integer("status_2xx").notNull().default(0),
		status3xx: integer("status_3xx").notNull().default(0),
		status4xx: integer("status_4xx").notNull().default(0),
		status5xx: integer("status_5xx").notNull().default(0),
		bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
		durationSumMs: bigint("duration_sum_ms", { mode: "number" }).notNull().default(0),
		latencyHist: integer("latency_hist").array().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.serviceId, t.minute] }),
		index("request_minute_org_minute_idx").on(t.organizationId, t.minute),
		index("request_minute_minute_idx").on(t.minute),
	],
);

/**
 * A bounded ring of the most recent requests. Never holds headers, cookies, query strings or full client
 * addresses (the record schema has no field for them). A request that matched no service of the node's
 * organization has a null `service_id` and still belongs to that organization.
 */
export const requestLog = pgTable(
	"request_log",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		organizationId: orgFk(),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "cascade" }),
		serviceId: text("service_id").references(() => service.id, { onDelete: "cascade" }),
		ts: tstz("ts").notNull(),
		host: text("host").notNull(),
		method: text("method").notNull(),
		/** Path without the query string. */
		path: text("path").notNull(),
		status: integer("status").notNull(),
		durationMs: real("duration_ms").notNull(),
		bytes: bigint("bytes", { mode: "number" }).notNull(),
		/** IPv4 /24 or IPv6 /48. */
		clientIp: text("client_ip").notNull(),
		router: text("router").notNull(),
		/**
		 * Which leg of a canary answered, read from the proxy's backend name: `stable` or `canary`. Null for
		 * ordinary traffic. `revision` is the eight character tag of the revision that leg runs.
		 */
		variant: text("variant"),
		revision: text("revision"),
	},
	(t) => [
		index("request_log_org_ts_idx").on(t.organizationId, t.ts, t.id),
		index("request_log_service_ts_idx").on(t.serviceId, t.ts),
		index("request_log_node_idx").on(t.nodeId),
		index("request_log_ts_idx").on(t.ts),
		check(
			"request_log_variant_chk",
			sql`${t.variant} is null or ${t.variant} in ('stable', 'canary')`,
		),
	],
);
