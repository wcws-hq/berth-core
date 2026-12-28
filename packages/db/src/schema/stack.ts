import { index, jsonb, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, envelope, updatedAt } from "./columns";
import { environment, node, project } from "./core";

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

/** Where a compose stack reads its file from when it is a git source. Never holds credentials. */
export type ComposeGitSource = {
	gitProviderId: string;
	repoUrl: string;
	ref: string;
	composePath: string;
};

/**
 * A named group of services created from one docker-compose file. The services are ordinary `service`
 * rows (`service.stack_id`); the stack only remembers the source, the stack-level environment and
 * which environment secrets it created.
 */
export const composeStack = pgTable(
	"compose_stack",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		environmentId: text("environment_id")
			.notNull()
			.references(() => environment.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		/** Part of service and secret names, so immutable. */
		slug: text("slug").notNull(),
		/** `paste`: the YAML below is the source. `git`: it is the last file read from `git`. */
		sourceKind: text("source_kind").notNull(),
		git: jsonb("git").$type<ComposeGitSource>(),
		/** The compose file last applied. Not secret: credentials belong in the stack environment. */
		yaml: text("yaml").notNull(),
		/** Stack-level `.env` text, one envelope (AAD `compose_stack.env_text:<id>`). */
		envText: envelope("env_text").notNull(),
		nodeId: text("node_id")
			.notNull()
			.references(() => node.id, { onDelete: "restrict" }),
		/** Prefix of every service name (`<prefix>-<compose name>`); null keeps the compose names. */
		namePrefix: text("name_prefix"),
		/** Names of the environment secrets this stack created, removed again with the stack. */
		managedSecrets: jsonb("managed_secrets").$type<string[]>().notNull().default([]),
		createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("compose_stack_env_slug_uq").on(t.environmentId, t.slug),
		index("compose_stack_org_idx").on(t.organizationId),
	],
);

export const tag = pgTable(
	"tag",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		/** One of `TAG_COLORS`. */
		color: text("color").notNull(),
		createdAt: createdAt(),
	},
	(t) => [uniqueIndex("tag_org_name_uq").on(t.organizationId, t.name)],
);

export const projectTag = pgTable(
	"project_tag",
	{
		organizationId: orgFk(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		tagId: text("tag_id")
			.notNull()
			.references(() => tag.id, { onDelete: "cascade" }),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.tagId] }),
		index("project_tag_tag_idx").on(t.tagId),
		index("project_tag_org_idx").on(t.organizationId),
	],
);
