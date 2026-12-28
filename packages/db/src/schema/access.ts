import {
	boolean,
	customType,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, envelope, tstz, updatedAt } from "./columns";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
	dataType: () => "bytea",
});

const orgFk = () =>
	text("organization_id")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" });

/**
 * DNS provider of an organization. A domain references it from `domains[].dnsProviderId` to get a Let's Encrypt
 * certificate through the DNS-01 challenge (wildcards need it). The credentials are one envelope and never leave the
 * control plane except inside the signed `node.prepare` command.
 */
export const dnsProvider = pgTable(
	"dns_provider",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		name: text("name").notNull(),
		/** `cloudflare`, `route53`, `digitalocean` or `hetzner`. Fixed for the life of the row: credentials are bound to it. */
		kind: text("kind").notNull(),
		/** Envelope with AAD `dns_provider.credentials:<id>`. JSON of the provider's credential fields. */
		credentials: envelope("credentials").notNull(),
		lastTestAt: tstz("last_test_at"),
		lastTestOk: boolean("last_test_ok"),
		/** Scrubbed one-line outcome of the last test (provider status and the zones it saw), never a credential. */
		lastTestMessage: text("last_test_message"),
		createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("dns_provider_org_name_uq").on(t.organizationId, t.name)],
);

/** OpenID Connect provider an organization lets its people sign in with. */
export const ssoProvider = pgTable(
	"sso_provider",
	{
		id: text("id").primaryKey(),
		organizationId: orgFk(),
		/** Shown on the sign-in page ("Continue with <name>"). */
		name: text("name").notNull(),
		/** Issuer URL exactly as the provider's discovery document states it. Endpoints come from discovery. */
		issuer: text("issuer").notNull(),
		clientId: text("client_id").notNull(),
		/** Envelope with AAD `sso_provider.client_secret:<id>`. */
		clientSecret: envelope("client_secret").notNull(),
		/**
		 * Host of the token endpoint the secret was approved for (from discovery, at save time). The secret is only ever sent
		 * to this host: a discovery document that points elsewhere later is refused until an admin saves the provider again.
		 */
		tokenHost: text("token_host").notNull(),
		scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
		/** Lowercase domains an email may belong to. Never empty: an empty list would admit every verified address. */
		allowedDomains: jsonb("allowed_domains").$type<string[]>().notNull().default([]),
		/** Role of a newly provisioned member. Never `owner`. */
		defaultRole: text("default_role").notNull(),
		/** ID token claim that carries the groups (default `groups`). */
		groupsClaim: text("groups_claim").notNull().default("groups"),
		/** Admin-defined group to role mapping, first match wins. Never maps to `owner`. */
		roleMappings: jsonb("role_mappings")
			.$type<{ group: string; role: string }[]>()
			.notNull()
			.default([]),
		enabled: boolean("enabled").notNull().default(true),
		lastTestAt: tstz("last_test_at"),
		lastTestOk: boolean("last_test_ok"),
		lastTestMessage: text("last_test_message"),
		createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
		/**
		 * Who last set the roles this provider hands out (`defaultRole`, `roleMappings`). At every login they must still
		 * be a member holding every permission of the role being given, so an identity provider cannot outlive the
		 * authority of the person who configured it.
		 */
		rolesSetBy: text("roles_set_by").references(() => user.id, { onDelete: "set null" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [uniqueIndex("sso_provider_org_name_uq").on(t.organizationId, t.name)],
);

/** A person known to a provider by its `sub`. Linking is explicit: a matching email alone never joins an existing account. */
export const ssoIdentity = pgTable(
	"sso_identity",
	{
		id: text("id").primaryKey(),
		providerId: text("provider_id")
			.notNull()
			.references(() => ssoProvider.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		subject: text("subject").notNull(),
		email: text("email").notNull(),
		createdAt: createdAt(),
		lastLoginAt: tstz("last_login_at"),
	},
	(t) => [
		uniqueIndex("sso_identity_provider_subject_uq").on(t.providerId, t.subject),
		uniqueIndex("sso_identity_provider_user_uq").on(t.providerId, t.userId),
		index("sso_identity_user_idx").on(t.userId),
	],
);

/**
 * One pending authorization-code flow. `id` is the SHA-256 of the `state` value that travels through the provider;
 * the browser holds a second random value (a Lax cookie) whose hash is `binderHash`, so a callback only completes in the
 * browser that started it. Rows are single use and expire after ten minutes.
 */
export const ssoLogin = pgTable(
	"sso_login",
	{
		id: text("id").primaryKey(),
		providerId: text("provider_id")
			.notNull()
			.references(() => ssoProvider.id, { onDelete: "cascade" }),
		binderHash: text("binder_hash").notNull(),
		nonce: text("nonce").notNull(),
		/** Envelope with AAD `sso_login.code_verifier:<id>`. */
		codeVerifier: envelope("code_verifier").notNull(),
		/** `login`, or `link` for a signed-in user adding the provider to their own account. */
		mode: text("mode").notNull(),
		linkUserId: text("link_user_id").references(() => user.id, { onDelete: "cascade" }),
		/** Where the browser goes after a successful login. Always a same-site path. */
		returnTo: text("return_to").notNull().default("/"),
		expiresAt: tstz("expires_at").notNull(),
		createdAt: createdAt(),
	},
	(t) => [index("sso_login_expires_idx").on(t.expiresAt)],
);

/** Logo or favicon of the instance. One row per kind, the bytes are validated and sanitized before they are stored. */
export const brandingAsset = pgTable("branding_asset", {
	kind: text("kind").primaryKey(),
	contentType: text("content_type").notNull(),
	bytes: bytea("bytes").notNull(),
	sizeBytes: integer("size_bytes").notNull(),
	/** SHA-256 of the stored bytes, lowercase hex. Used as the ETag and as the cache-busting version. */
	sha256: text("sha256").notNull(),
	updatedAt: updatedAt(),
});
