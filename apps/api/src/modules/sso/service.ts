import { AsyncLocalStorage } from "node:async_hooks";
import type { Keyring } from "@wcws/crypto";
import {
	account,
	customRole,
	type DbOrTx,
	type Envelope,
	instanceSetting,
	member,
	passkey as passkeyTable,
	ssoIdentity,
	ssoProvider,
	toEnvelope,
} from "@wcws/db";
import { AppError, BUILTIN_ROLES, HOSTNAME_RE } from "@wcws/shared";
import { and, count, eq, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { iso } from "../../util";
import { getOrgPolicy } from "../settings/service";
import { inspectProvider } from "./oidc";

export const clientSecretAad = (id: string): string => `sso_provider.client_secret:${id}`;
export const codeVerifierAad = (id: string): string => `sso_login.code_verifier:${id}`;

const SSO_CALLBACK_PATH = "/api/auth/sso/callback";
const DEFAULT_SCOPES = ["openid", "email", "profile"] as const;

/* ------------------------------------------------------------------ input */

const claimName = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9_:./@-]{1,100}$/, "letters, digits and _ : . / @ -");
const scope = z
	.string()
	.trim()
	.regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/, "a valid OAuth scope");
const domain = z
	.string()
	.trim()
	.toLowerCase()
	.regex(HOSTNAME_RE, "must be a domain such as example.com")
	.refine((d) => d.includes("."), "must be a domain such as example.com");

/** A role a provider may hand out. `owner` is never one of them: nobody becomes an owner through an identity provider. */
const ssoRole = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.refine((r) => r !== "owner", "The owner role cannot be given through single sign-on");

export const ProviderFieldsSchema = z.object({
	name: z.string().trim().min(1).max(64),
	issuer: z
		.string()
		.trim()
		.max(512)
		.refine((u) => {
			try {
				const url = new URL(u);
				return (
					(url.protocol === "https:" || url.protocol === "http:") &&
					!url.username &&
					!url.password &&
					!url.search &&
					!url.hash
				);
			} catch {
				return false;
			}
		}, "must be the issuer URL (https, no credentials, query or fragment)"),
	clientId: z
		.string()
		.trim()
		.min(1)
		.max(256)
		.regex(/^[^\s]+$/, "must not contain spaces"),
	scopes: z
		.array(scope)
		.max(16)
		.default([...DEFAULT_SCOPES]),
	allowedDomains: z.array(domain).min(1, "Add at least one allowed email domain").max(32),
	defaultRole: ssoRole,
	groupsClaim: claimName.default("groups"),
	roleMappings: z
		.array(z.object({ group: z.string().trim().min(1).max(256), role: ssoRole }))
		.max(50)
		.default([]),
	enabled: z.boolean().default(true),
});
export const ClientSecretSchema = z.string().min(1).max(512);

/** Scopes always start with `openid`; duplicates are folded. */
export const normalizeScopes = (scopes: readonly string[]): string[] => [
	...new Set(["openid", ...scopes]),
];

/* ------------------------------------------------------------------ rows and DTOs */

export type SsoProviderRow = typeof ssoProvider.$inferSelect;

/**
 * What an admin sees. There is no field for the client secret, and nothing it could be derived from: only `hasSecret`.
 */
export function toDto(row: Omit<SsoProviderRow, "clientSecret">, identityCount: number) {
	return {
		id: row.id,
		name: row.name,
		issuer: row.issuer,
		clientId: row.clientId,
		hasSecret: true as const,
		tokenHost: row.tokenHost,
		scopes: row.scopes,
		allowedDomains: row.allowedDomains,
		defaultRole: row.defaultRole,
		groupsClaim: row.groupsClaim,
		roleMappings: row.roleMappings,
		enabled: row.enabled,
		identityCount,
		lastTest:
			row.lastTestAt === null
				? null
				: {
						at: iso(row.lastTestAt),
						ok: row.lastTestOk === true,
						message: row.lastTestMessage ?? "",
					},
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

export function sealClientSecret(keyring: Keyring, id: string, secret: string): Envelope {
	return toEnvelope(keyring.encrypt(secret, clientSecretAad(id)));
}

export function openClientSecret(
	keyring: Keyring,
	row: Pick<SsoProviderRow, "id" | "clientSecret">,
): string {
	try {
		return keyring.decrypt(row.clientSecret, clientSecretAad(row.id));
	} catch {
		throw new AppError("INTERNAL", "The identity provider's client secret could not be decrypted.");
	}
}

/** Redirect URI the identity provider has to allow. Derived from the public base URL, never from a request header. */
export const redirectUriFor = (baseUrl: string): string =>
	new URL(SSO_CALLBACK_PATH, baseUrl).toString();

/** Whether the organization lets single sign-on providers live on private networks. */
export async function allowsPrivateProviders(db: DbOrTx, organizationId: string): Promise<boolean> {
	return (await getOrgPolicy(db, organizationId)).allowPrivateSsoProviders;
}

/* ------------------------------------------------------------------ roles */

/**
 * A role a provider may give: a built-in role other than owner, or a custom role of the provider's organization.
 * Checked when the provider is saved and again at every login, so a deleted custom role cannot leave members with a
 * role that grants nothing (or, worse, something else).
 */
export async function roleExistsForSso(
	db: DbOrTx,
	organizationId: string,
	role: string,
): Promise<boolean> {
	if (role === "owner") return false;
	if ((BUILTIN_ROLES as readonly string[]).includes(role)) return true;
	const row = (
		await db
			.select({ id: customRole.id })
			.from(customRole)
			.where(and(eq(customRole.id, role), eq(customRole.organizationId, organizationId)))
			.limit(1)
	)[0];
	return row !== undefined;
}

/** First mapping whose group the person has, else null. Group names are compared exactly. */
export function mappedRole(
	groups: readonly string[],
	mappings: readonly { group: string; role: string }[],
): string | null {
	const have = new Set(groups);
	return mappings.find((m) => have.has(m.group))?.role ?? null;
}

/* ------------------------------------------------------------------ email */

/** The address lowercased, when it is a plain `local@domain`; null otherwise. */
export function normalizeEmail(email: string): { address: string; domain: string } | null {
	const address = email.trim().toLowerCase();
	const at = address.lastIndexOf("@");
	if (at < 1 || at !== address.indexOf("@") || /\s/.test(address) || address.length > 254)
		return null;
	const host = address.slice(at + 1);
	return HOSTNAME_RE.test(host) ? { address, domain: host } : null;
}

/* ------------------------------------------------------------------ enforce */

const SSO_SETTINGS_KEY = "org.sso";
const SsoSettingsSchema = z.object({ enforce: z.boolean().default(false) });
export type SsoSettings = z.infer<typeof SsoSettingsSchema>;

export async function getSsoSettings(db: DbOrTx, organizationId: string): Promise<SsoSettings> {
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, organizationId),
					eq(instanceSetting.key, SSO_SETTINGS_KEY),
				),
			)
			.limit(1)
	)[0];
	return SsoSettingsSchema.parse(row?.value ?? {});
}

export async function saveSsoSettings(
	db: DbOrTx,
	organizationId: string,
	settings: SsoSettings,
): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId, key: SSO_SETTINGS_KEY, value: settings })
		.onConflictDoUpdate({
			target: [instanceSetting.organizationId, instanceSetting.key],
			targetWhere: sql`organization_id is not null`,
			set: { value: settings, updatedAt: new Date() },
		});
}

/**
 * Whether a person may not sign in with a local credential (password or passkey): they belong, as anything but an
 * owner, to an organization that enforces single sign-on. Owners keep their local credentials as the break-glass way in
 * when the identity provider is down or misconfigured. An owner of any organization keeps them everywhere, so one
 * organization's setting can never lock the owner of another out of the instance.
 */
export async function localLoginBlocked(db: DbOrTx, userId: string): Promise<boolean> {
	const ownsAnOrganization = await db
		.select({ id: member.id })
		.from(member)
		.where(and(eq(member.userId, userId), eq(member.role, "owner")))
		.limit(1);
	if (ownsAnOrganization.length > 0) return false;
	const rows = await db
		.select({ organizationId: member.organizationId })
		.from(member)
		.innerJoin(
			instanceSetting,
			and(
				eq(instanceSetting.organizationId, member.organizationId),
				eq(instanceSetting.key, SSO_SETTINGS_KEY),
			),
		)
		.where(and(eq(member.userId, userId), sql`${instanceSetting.value} ->> 'enforce' = 'true'`))
		.limit(1);
	return rows.length > 0;
}

/* ------------------------------------------------------------------ guards */

/** How many enabled providers an organization has, optionally not counting one. */
export async function enabledProviderCount(
	db: DbOrTx,
	organizationId: string,
	except?: string,
): Promise<number> {
	const rows = await db
		.select({ n: count() })
		.from(ssoProvider)
		.where(
			and(
				eq(ssoProvider.organizationId, organizationId),
				eq(ssoProvider.enabled, true),
				except === undefined ? undefined : ne(ssoProvider.id, except),
			),
		);
	return rows[0]?.n ?? 0;
}

/** Whether the person has a way to sign in that does not involve a provider: a password or a passkey. */
export async function hasLocalLogin(db: DbOrTx, userId: string): Promise<boolean> {
	const password = await db
		.select({ n: count() })
		.from(account)
		.where(
			and(
				eq(account.userId, userId),
				eq(account.providerId, "credential"),
				isNotNull(account.password),
			),
		);
	if ((password[0]?.n ?? 0) > 0) return true;
	const keys = await db
		.select({ n: count() })
		.from(passkeyTable)
		.where(eq(passkeyTable.userId, userId));
	return (keys[0]?.n ?? 0) > 0;
}

/** Providers (of any organization) the person has linked. */
export async function linkedProviderIds(db: DbOrTx, userId: string): Promise<Set<string>> {
	const rows = await db
		.select({ providerId: ssoIdentity.providerId })
		.from(ssoIdentity)
		.where(eq(ssoIdentity.userId, userId));
	return new Set(rows.map((r) => r.providerId));
}

/* ------------------------------------------------------------------ session gate */

const ssoSession = new AsyncLocalStorage<true>();

/**
 * Runs `fn` as the single place a session may be created for someone whose organization enforces single sign-on. The
 * session hook in `auth.ts` refuses every other creation (password, passkey, second factor) for such a person.
 */
export const asSsoSession = <T>(fn: () => Promise<T>): Promise<T> => ssoSession.run(true, fn);
export const insideSsoSession = (): boolean => ssoSession.getStore() === true;

/* ------------------------------------------------------------------ discovery */

export type DiscoveryOutcome = { tokenHost: string; signingKeys: number };

/** Fresh discovery under the organization's outbound policy, reduced to what gets pinned and shown. */
export async function discoverForSave(
	db: DbOrTx,
	organizationId: string,
	issuer: string,
): Promise<DiscoveryOutcome> {
	const { meta, signingKeys } = await inspectProvider(issuer, {
		allowPrivate: await allowsPrivateProviders(db, organizationId),
	});
	return { tokenHost: new URL(meta.token_endpoint).host, signingKeys };
}
