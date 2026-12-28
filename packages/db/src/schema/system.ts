import { sql } from "drizzle-orm";
import { bigint, index, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { createdAt, envelope, tstz, updatedAt } from "./columns";

/**
 * Hash-chained, append-only (UPDATE, DELETE and TRUNCATE are rejected by triggers, see the
 * `audit_append_only` migration). `organization_id` deliberately has no foreign key: rows must
 * survive organization deletion and a cascade would be an UPDATE/DELETE. One global chain is used
 * so deleting a whole organization's history is also detectable.
 */
export const auditLog = pgTable(
	"audit_log",
	{
		id: text("id").primaryKey(),
		seq: bigint("seq", { mode: "number" }).notNull().unique(),
		organizationId: text("organization_id"),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id"),
		actorLabel: text("actor_label"),
		action: text("action").notNull(),
		resourceType: text("resource_type"),
		resourceId: text("resource_id"),
		resourceName: text("resource_name"),
		metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
		ip: text("ip"),
		userAgent: text("user_agent"),
		requestId: text("request_id"),
		ts: tstz("ts").notNull(),
		prevHash: text("prev_hash").notNull(),
		hash: text("hash").notNull(),
	},
	(t) => [
		index("audit_log_org_seq_idx").on(t.organizationId, t.seq),
		index("audit_log_action_idx").on(t.action),
		index("audit_log_actor_idx").on(t.actorId),
		index("audit_log_resource_idx").on(t.resourceType, t.resourceId),
	],
);

/** Encrypted instance-level key material (CA private key, command signing key). */
export const instanceSecret = pgTable("instance_secret", {
	name: text("name").primaryKey(),
	/** Envelope with AAD `instance_secret.value:<name>`. */
	value: envelope("value").notNull(),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/** Key/value settings. `organization_id` null = instance-wide, otherwise per organization. */
export const instanceSetting = pgTable(
	"instance_setting",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "cascade",
		}),
		key: text("key").notNull(),
		value: jsonb("value").$type<unknown>().notNull(),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex("instance_setting_global_key_uq").on(t.key).where(sql`organization_id is null`),
		uniqueIndex("instance_setting_org_key_uq")
			.on(t.organizationId, t.key)
			.where(sql`organization_id is not null`),
	],
);
