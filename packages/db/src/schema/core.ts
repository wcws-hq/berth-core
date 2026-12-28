import type { CanaryState, ServiceSpec } from "@wcws/shared";
import { DEPLOYMENT_STATUSES, NODE_STATUSES, RUNTIME_KINDS } from "@wcws/shared";
import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigserial,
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

const inList = (column: string, values: readonly string[]) =>
	sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

const userFk = (name: string) => text(name).references(() => user.id, { onDelete: "set null" });

export const customRole = pgTable(
	"custom_role",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		description: text("description").notNull().default(""),
		permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("custom_role_org_name_uq").on(t.organizationId, t.name)],
);

export const project = pgTable(
	"project",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description").notNull().default(""),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("project_org_slug_uq").on(t.organizationId, t.slug)],
);

export const environment = pgTable(
	"environment",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		/** Pod Security Admission level enforced on the environment namespace. */
		podSecurity: text("pod_security").notNull().default("restricted"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("environment_project_slug_uq").on(t.projectId, t.slug),
		index("environment_org_idx").on(t.organizationId),
		check("environment_pod_security_chk", inList("pod_security", ["restricted", "baseline"])),
	],
);

export const node = pgTable(
	"node",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		status: text("status").notNull().default("pending"),
		runtime: text("runtime").notNull().default("docker"),
		capabilities: jsonb("capabilities").$type<string[]>().notNull().default([]),
		hostname: text("hostname"),
		agentVersion: text("agent_version"),
		/** Free-form facts reported by the agent (os, arch, engine version, kubernetes version). */
		info: jsonb("info").$type<Record<string, unknown>>().notNull().default({}),
		labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
		certSerial: text("cert_serial"),
		certFingerprint: text("cert_fingerprint"),
		certExpiresAt: tstz("cert_expires_at"),
		lastSeenAt: tstz("last_seen_at"),
		revokedAt: tstz("revoked_at"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("node_org_name_uq").on(t.organizationId, t.name),
		uniqueIndex("node_cert_fingerprint_uq").on(t.certFingerprint),
		check("node_status_chk", inList("status", NODE_STATUSES)),
		check("node_runtime_chk", inList("runtime", RUNTIME_KINDS)),
	],
);

export const enrollToken = pgTable(
	"enroll_token",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		/** sha256 of the secret part of the join token; the secret itself is shown once and never stored. */
		tokenHash: text("token_hash").notNull().unique(),
		runtime: text("runtime").notNull().default("docker"),
		expiresAt: tstz("expires_at").notNull(),
		usedAt: tstz("used_at"),
		usedByNodeId: text("used_by_node_id").references(() => node.id, { onDelete: "set null" }),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
	},
	(t) => [
		index("enroll_token_org_idx").on(t.organizationId),
		check("enroll_token_runtime_chk", inList("runtime", RUNTIME_KINDS)),
	],
);

export const service = pgTable(
	"service",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		environmentId: text("environment_id")
			.notNull()
			.references(() => environment.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		kind: text("kind").notNull().default("app"),
		/** Current desired spec. Every change also writes an immutable `service_revision`. */
		spec: jsonb("spec").$type<ServiceSpec>().notNull(),
		/** Latest revision id; not a foreign key to avoid a circular dependency with service_revision. */
		currentRevisionId: text("current_revision_id"),
		nodeId: text("node_id").references(() => node.id, { onDelete: "restrict" }),
		desiredState: text("desired_state").notNull().default("running"),
		autoDeploy: boolean("auto_deploy").notNull().default(false),
		/** Pull requests on the tracked repository get an ephemeral preview service (webhook driven). */
		previewsEnabled: boolean("previews_enabled").notNull().default(false),
		/** Preview deployments: the service this one was cloned from and the pull request number. */
		previewOfId: text("preview_of_id"),
		previewNumber: integer("preview_number"),
		/** The compose stack this service belongs to (`compose_stack.id`); not a foreign key, the stack module keeps it consistent. */
		stackId: text("stack_id"),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("service_env_name_uq").on(t.environmentId, t.name),
		index("service_org_idx").on(t.organizationId),
		index("service_node_idx").on(t.nodeId),
		index("service_stack_idx").on(t.stackId),
		check("service_kind_chk", inList("kind", ["app", "database"])),
		check("service_desired_state_chk", inList("desired_state", ["running", "stopped"])),
	],
);

export const serviceRevision = pgTable(
	"service_revision",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		number: integer("number").notNull(),
		/** Immutable snapshot (trigger-enforced). Secret values are never part of it, only references. */
		spec: jsonb("spec").$type<ServiceSpec>().notNull(),
		specHash: text("spec_hash").notNull(),
		/** Resolved image reference (digest) once built or pulled. Set at most once. */
		image: text("image"),
		/** Set when a rollback created this revision as a copy of an older one; image reuse follows it. */
		restoredFromId: text("restored_from_id").references((): AnyPgColumn => serviceRevision.id, {
			onDelete: "set null",
		}),
		note: text("note").notNull().default(""),
		createdBy: userFk("created_by"),
		createdAt: createdAt(),
	},
	(t) => [
		uniqueIndex("service_revision_service_number_uq").on(t.serviceId, t.number),
		index("service_revision_org_idx").on(t.organizationId),
	],
);

/** Statuses of a deployment a worker is executing. `queued` is waiting, not running, so several may queue per service. */
const IN_FLIGHT_STATUSES = DEPLOYMENT_STATUSES.filter(
	(s) => !["queued", "succeeded", "failed", "cancelled", "rolled_back"].includes(s),
);

export const deployment = pgTable(
	"deployment",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		serviceId: text("service_id")
			.notNull()
			.references(() => service.id, { onDelete: "cascade" }),
		revisionId: text("revision_id")
			.notNull()
			.references(() => serviceRevision.id, { onDelete: "cascade" }),
		status: text("status").notNull().default("queued"),
		trigger: text("trigger").notNull().default("manual"),
		triggeredBy: userFk("triggered_by"),
		nodeId: text("node_id").references(() => node.id, { onDelete: "set null" }),
		image: text("image"),
		/** Build without the layer cache (a rebuild). Read by the worker when it builds. */
		noCache: boolean("no_cache").notNull().default(false),
		commitSha: text("commit_sha"),
		commitMessage: text("commit_message"),
		error: text("error"),
		/**
		 * Position and evaluation table of a stepped canary rollout (`strategy.slo`); null for every other
		 * deployment. The decision loop reads and writes it, and a restarted API resumes from it.
		 */
		canary: jsonb("canary").$type<CanaryState>(),
		/** Set by the worker while it holds the deployment; lets a restarted API resume or fail it. */
		lockedAt: tstz("locked_at"),
		queuedAt: tstz("queued_at").notNull().defaultNow(),
		startedAt: tstz("started_at"),
		finishedAt: tstz("finished_at"),
		createdAt: createdAt(),
	},
	(t) => [
		index("deployment_service_created_idx").on(t.serviceId, t.createdAt),
		index("deployment_org_created_idx").on(t.organizationId, t.createdAt),
		index("deployment_status_idx").on(t.status),
		// The worker claims the oldest queued deployment.
		index("deployment_queue_idx").on(t.status, t.queuedAt),
		// At most one running deployment per service; any number may wait in the queue.
		uniqueIndex("deployment_one_active_per_service")
			.on(t.serviceId)
			.where(inList("status", IN_FLIGHT_STATUSES)),
		check("deployment_status_chk", inList("status", DEPLOYMENT_STATUSES)),
		check(
			"deployment_trigger_chk",
			inList("trigger", ["manual", "rollback", "webhook", "preview", "template", "api", "restart"]),
		),
	],
);

/**
 * The deploy hook of a service: `POST /hooks/deploy/<serviceId>/<token>` queues a deployment of its current spec. Only a
 * SHA-256 of the token is stored (the token has 256 bits of randomness, so a fast hash is enough); it is shown once.
 */
export const serviceDeployHook = pgTable("service_deploy_hook", {
	serviceId: text("service_id")
		.primaryKey()
		.references(() => service.id, { onDelete: "cascade" }),
	organizationId: orgFk(),
	tokenHash: text("token_hash").notNull(),
	createdBy: userFk("created_by"),
	createdAt: createdAt(),
});

export const deploymentLog = pgTable(
	"deployment_log",
	{
		id: bigserial("id", { mode: "number" }).primaryKey(),
		organizationId: orgFk(),
		deploymentId: text("deployment_id")
			.notNull()
			.references(() => deployment.id, { onDelete: "cascade" }),
		ts: tstz("ts").notNull().defaultNow(),
		stream: text("stream").notNull().default("stdout"),
		line: text("line").notNull(),
	},
	(t) => [
		index("deployment_log_deployment_idx").on(t.deploymentId, t.id),
		// Retention deletes by age without knowing the deployment.
		index("deployment_log_ts_idx").on(t.ts),
		check("deployment_log_stream_chk", inList("stream", ["stdout", "stderr", "system"])),
	],
);
