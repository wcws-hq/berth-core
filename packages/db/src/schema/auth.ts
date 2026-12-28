import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { tstz } from "./columns";

/*
 * Tables owned by Better Auth. Property names are the model field names the drizzle adapter looks up
 * (verified against getAuthTables() for the organization, twoFactor, passkey and apiKey plugins);
 * column names are snake_case.
 */

export const user = pgTable("user", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: boolean("email_verified").notNull().default(false),
	image: text("image"),
	twoFactorEnabled: boolean("two_factor_enabled").default(false),
	createdAt: tstz("created_at").notNull().defaultNow(),
	updatedAt: tstz("updated_at").notNull().defaultNow(),
	/**
	 * Set when the account was created by an organization's single sign-on provider: the organization whose identity
	 * provider vouched for the email. Such an account can only join that organization; it never sees or accepts
	 * another organization's invitation. Deliberately not a foreign key, so deleting the provider or the organization
	 * cannot turn the account back into one that may accept anything.
	 */
	ssoOrganizationId: text("sso_organization_id"),
});

export const session = pgTable(
	"session",
	{
		id: text("id").primaryKey(),
		expiresAt: tstz("expires_at").notNull(),
		token: text("token").notNull().unique(),
		createdAt: tstz("created_at").notNull().defaultNow(),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		activeOrganizationId: text("active_organization_id"),
	},
	(t) => [index("session_user_id_idx").on(t.userId), index("session_expires_idx").on(t.expiresAt)],
);

export const account = pgTable(
	"account",
	{
		id: text("id").primaryKey(),
		accountId: text("account_id").notNull(),
		providerId: text("provider_id").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text("access_token"),
		refreshToken: text("refresh_token"),
		idToken: text("id_token"),
		accessTokenExpiresAt: tstz("access_token_expires_at"),
		refreshTokenExpiresAt: tstz("refresh_token_expires_at"),
		scope: text("scope"),
		password: text("password"),
		createdAt: tstz("created_at").notNull().defaultNow(),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
	},
	(t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = pgTable(
	"verification",
	{
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: tstz("expires_at").notNull(),
		createdAt: tstz("created_at").notNull().defaultNow(),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
	},
	(t) => [
		index("verification_identifier_idx").on(t.identifier),
		index("verification_expires_idx").on(t.expiresAt),
	],
);

export const organization = pgTable(
	"organization",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),
		logo: text("logo"),
		createdAt: tstz("created_at").notNull().defaultNow(),
		metadata: text("metadata"),
		/**
		 * True for the one organization that runs the instance: the one first-run setup creates. Instance-wide
		 * capabilities (platform backup, updater, platform info, unscoped platform logs) belong to it alone.
		 */
		isOperator: boolean("is_operator").notNull().default(false),
	},
	(t) => [
		// At most one operator organization, so the flag can never be handed to a second tenant by accident.
		uniqueIndex("organization_operator_uq").on(t.isOperator).where(sql`is_operator`),
	],
);

export const member = pgTable(
	"member",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** A built-in role name (owner/admin/developer/viewer) or a `custom_role.id`. */
		role: text("role").notNull().default("viewer"),
		createdAt: tstz("created_at").notNull().defaultNow(),
	},
	(t) => [
		index("member_organization_id_idx").on(t.organizationId),
		index("member_user_id_idx").on(t.userId),
		uniqueIndex("member_org_user_uq").on(t.organizationId, t.userId),
	],
);

export const invitation = pgTable(
	"invitation",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		role: text("role"),
		status: text("status").notNull().default("pending"),
		expiresAt: tstz("expires_at").notNull(),
		createdAt: tstz("created_at").notNull().defaultNow(),
		inviterId: text("inviter_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(t) => [
		index("invitation_organization_id_idx").on(t.organizationId),
		index("invitation_email_idx").on(t.email),
		// One pending invitation per organization and address, whatever the case of the address.
		uniqueIndex("invitation_pending_uq")
			.on(t.organizationId, sql`lower(${t.email})`)
			.where(sql`${t.status} = 'pending'`),
	],
);

export const twoFactor = pgTable(
	"two_factor",
	{
		id: text("id").primaryKey(),
		secret: text("secret").notNull(),
		backupCodes: text("backup_codes").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		verified: boolean("verified").default(true),
		failedVerificationCount: integer("failed_verification_count").default(0),
		lockedUntil: tstz("locked_until"),
	},
	(t) => [
		index("two_factor_secret_idx").on(t.secret),
		index("two_factor_user_id_idx").on(t.userId),
	],
);

export const passkey = pgTable(
	"passkey",
	{
		id: text("id").primaryKey(),
		name: text("name"),
		publicKey: text("public_key").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		credentialID: text("credential_id").notNull(),
		counter: integer("counter").notNull(),
		deviceType: text("device_type").notNull(),
		backedUp: boolean("backed_up").notNull(),
		transports: text("transports"),
		createdAt: tstz("created_at"),
		aaguid: text("aaguid"),
	},
	(t) => [
		index("passkey_user_id_idx").on(t.userId),
		index("passkey_credential_id_idx").on(t.credentialID),
	],
);

export const apikey = pgTable(
	"apikey",
	{
		id: text("id").primaryKey(),
		configId: text("config_id").notNull().default("default"),
		name: text("name"),
		start: text("start"),
		referenceId: text("reference_id").notNull(),
		prefix: text("prefix"),
		/** Better Auth stores a hash of the key, never the key itself. */
		key: text("key").notNull(),
		refillInterval: integer("refill_interval"),
		refillAmount: integer("refill_amount"),
		lastRefillAt: tstz("last_refill_at"),
		enabled: boolean("enabled").default(true),
		rateLimitEnabled: boolean("rate_limit_enabled").default(true),
		rateLimitTimeWindow: integer("rate_limit_time_window").default(86_400_000),
		rateLimitMax: integer("rate_limit_max").default(10),
		requestCount: integer("request_count").default(0),
		remaining: integer("remaining"),
		lastRequest: tstz("last_request"),
		expiresAt: tstz("expires_at"),
		createdAt: tstz("created_at").notNull().defaultNow(),
		updatedAt: tstz("updated_at").notNull().defaultNow(),
		permissions: text("permissions"),
		metadata: text("metadata"),
	},
	(t) => [
		index("apikey_config_id_idx").on(t.configId),
		index("apikey_reference_id_idx").on(t.referenceId),
		index("apikey_key_idx").on(t.key),
	],
);

/**
 * One-time password reset links. Only a hash of the secret half of the token is stored. At most one
 * link per user is live (unused and not invalidated); issuing a new one invalidates the old.
 */
export const passwordReset = pgTable(
	"password_reset",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** sha256 of the secret part of the token, hex. */
		tokenHash: text("token_hash").notNull(),
		expiresAt: tstz("expires_at").notNull(),
		usedAt: tstz("used_at"),
		invalidatedAt: tstz("invalidated_at"),
		/** `admin` (a member with `member:reset_password`) or `cli` (the server operator). */
		issuedVia: text("issued_via").notNull(),
		/** User id of the admin who issued it; null for the CLI. */
		issuedBy: text("issued_by"),
		createdAt: tstz("created_at").notNull().defaultNow(),
	},
	(t) => [
		index("password_reset_user_id_idx").on(t.userId),
		uniqueIndex("password_reset_live_uq")
			.on(t.userId)
			.where(sql`used_at is null and invalidated_at is null`),
		check("password_reset_via_chk", sql`issued_via in ('admin', 'cli')`),
	],
);
