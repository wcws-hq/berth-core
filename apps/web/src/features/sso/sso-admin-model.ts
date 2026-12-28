import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { HOSTNAME_RE } from "@wcws/shared";
import { ssoErrorMessage } from "./sso-model";

/* Pure model for Settings > Single sign-on: the provider form, the checks it runs before a request is made, the
 * update diff, and the audit hints. The API validates again and owns every rule that needs the database. */

type Outputs = inferRouterOutputs<AppRouter>;
export type SsoListData = Outputs["sso"]["list"];
export type SsoProviderDto = SsoListData["items"][number];
export type AuditEntry = Outputs["audit"]["list"]["items"][number];

const DEFAULT_SCOPES = "openid email profile";
const DEFAULT_GROUPS_CLAIM = "groups";

interface MappingRow {
	rid: string;
	group: string;
	role: string;
}

export interface SsoFormValues {
	name: string;
	issuer: string;
	clientId: string;
	/** Write-only: empty on an existing provider means "keep the stored secret". */
	clientSecret: string;
	/** Space, comma or line separated. */
	scopes: string;
	allowedDomains: string;
	defaultRole: string;
	groupsClaim: string;
	mappings: MappingRow[];
	enabled: boolean;
}

type SsoFormField =
	| "name"
	| "issuer"
	| "clientId"
	| "clientSecret"
	| "scopes"
	| "allowedDomains"
	| "defaultRole"
	| "groupsClaim"
	| "mappings";

export type SsoFormErrors = Partial<Record<SsoFormField, string>>;

export const EMPTY_FORM: SsoFormValues = {
	name: "",
	issuer: "",
	clientId: "",
	clientSecret: "",
	scopes: DEFAULT_SCOPES,
	allowedDomains: "",
	defaultRole: "viewer",
	groupsClaim: DEFAULT_GROUPS_CLAIM,
	mappings: [],
	enabled: true,
};

export function formFromProvider(p: SsoProviderDto, newRid: () => string): SsoFormValues {
	return {
		name: p.name,
		issuer: p.issuer,
		clientId: p.clientId,
		clientSecret: "",
		scopes: p.scopes.join(" "),
		allowedDomains: p.allowedDomains.join("\n"),
		defaultRole: p.defaultRole,
		groupsClaim: p.groupsClaim,
		mappings: p.roleMappings.map((m) => ({ rid: newRid(), group: m.group, role: m.role })),
		enabled: p.enabled,
	};
}

/** Entries of a space, comma or line separated list, without repeats. */
export const parseScopes = (text: string): string[] => [
	...new Set(
		text
			.split(/[\s,]+/)
			.map((s) => s.trim())
			.filter(Boolean),
	),
];
export const parseDomains = (text: string): string[] =>
	parseScopes(text.toLowerCase().replace(/^@/gm, ""));

function issuerProblem(value: string): string | null {
	const v = value.trim();
	if (v === "") return "Enter the issuer URL of your identity provider.";
	try {
		const url = new URL(v);
		if (url.protocol !== "https:" && url.protocol !== "http:")
			return "The issuer must be an https URL.";
		if (url.username || url.password) return "The issuer URL must not contain credentials.";
		if (url.search || url.hash) return "The issuer URL must not have a query or a fragment.";
	} catch {
		return "Enter a full URL such as https://login.example.com.";
	}
	return null;
}

/** What the sign-in is set up to do is checked here; whether roles exist and the provider answers is the API's job. */
export function validateSsoForm(
	values: SsoFormValues,
	opts: { creating: boolean; secretRequired: boolean },
): SsoFormErrors {
	const errors: SsoFormErrors = {};
	if (values.name.trim() === "") errors.name = "Give the provider a name people will recognise.";
	else if (values.name.trim().length > 64) errors.name = "Use at most 64 characters.";
	const issuer = issuerProblem(values.issuer);
	if (issuer) errors.issuer = issuer;
	if (values.clientId.trim() === "") errors.clientId = "Enter the client ID.";
	else if (/\s/.test(values.clientId.trim()))
		errors.clientId = "The client ID cannot contain spaces.";
	if ((opts.creating || opts.secretRequired) && values.clientSecret === "") {
		errors.clientSecret = opts.creating
			? "Enter the client secret."
			: "Enter the client secret again. It is tied to the issuer and client ID.";
	}
	const domains = parseDomains(values.allowedDomains);
	const badDomain = domains.find((d) => !HOSTNAME_RE.test(d) || !d.includes("."));
	if (domains.length === 0)
		errors.allowedDomains = "Add at least one email domain that may sign in.";
	else if (badDomain) errors.allowedDomains = `"${badDomain}" is not a domain such as example.com.`;
	else if (domains.length > 32) errors.allowedDomains = "At most 32 domains.";
	if (parseScopes(values.scopes).length > 16) errors.scopes = "At most 16 scopes.";
	if (values.defaultRole === "" || values.defaultRole === "owner") {
		errors.defaultRole = "Pick a role below owner. Nobody becomes an owner through a provider.";
	}
	if (!/^[A-Za-z0-9_:./@-]{1,100}$/.test(values.groupsClaim.trim())) {
		errors.groupsClaim = "Use letters, digits and _ : . / @ - only.";
	}
	const incomplete = values.mappings.some((m) => m.group.trim() === "" || m.role === "");
	const owner = values.mappings.some((m) => m.role === "owner");
	if (incomplete)
		errors.mappings = "Fill in both the group and the role of every mapping, or remove the row.";
	else if (owner) errors.mappings = "A group cannot map to owner.";
	return errors;
}

/** The fields shared by create and update, normalised the way the API stores them. */
function commonFields(values: SsoFormValues) {
	const scopes = parseScopes(values.scopes);
	return {
		name: values.name.trim(),
		issuer: values.issuer.trim(),
		clientId: values.clientId.trim(),
		scopes: scopes.length > 0 ? scopes : parseScopes(DEFAULT_SCOPES),
		allowedDomains: parseDomains(values.allowedDomains),
		defaultRole: values.defaultRole,
		groupsClaim: values.groupsClaim.trim(),
		roleMappings: values.mappings.map((m) => ({ group: m.group.trim(), role: m.role })),
		enabled: values.enabled,
	};
}

export function toCreateInput(values: SsoFormValues) {
	return { ...commonFields(values), clientSecret: values.clientSecret };
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) =>
	JSON.stringify(a) === JSON.stringify(b);

/** The secret must be typed again when the issuer or the client ID changes. */
export function needsSecretAgain(existing: SsoProviderDto, values: SsoFormValues): boolean {
	return values.issuer.trim() !== existing.issuer || values.clientId.trim() !== existing.clientId;
}

/** Only what changed, so the audit entry lists real changes and an untouched secret is never resent. */
export function toUpdateInput(existing: SsoProviderDto, values: SsoFormValues) {
	const next = commonFields(values);
	return {
		id: existing.id,
		...(next.name === existing.name ? {} : { name: next.name }),
		...(next.issuer === existing.issuer ? {} : { issuer: next.issuer }),
		...(next.clientId === existing.clientId ? {} : { clientId: next.clientId }),
		...(sameList(next.scopes, existing.scopes) ? {} : { scopes: next.scopes }),
		...(sameList(next.allowedDomains, existing.allowedDomains)
			? {}
			: { allowedDomains: next.allowedDomains }),
		...(next.defaultRole === existing.defaultRole ? {} : { defaultRole: next.defaultRole }),
		...(next.groupsClaim === existing.groupsClaim ? {} : { groupsClaim: next.groupsClaim }),
		...(sameList(next.roleMappings, existing.roleMappings)
			? {}
			: { roleMappings: next.roleMappings }),
		...(next.enabled === existing.enabled ? {} : { enabled: next.enabled }),
		...(values.clientSecret === "" ? {} : { clientSecret: values.clientSecret }),
	};
}

/** Wording for the confirmation before enforcement is switched on. */
export const ENFORCE_CONFIRMATION = {
	title: "Require single sign-on?",
	body: [
		"Everyone except owners will have to sign in through an identity provider. Their passwords and passkeys stop working for this organization.",
		"Owners keep password and passkey access. That is the break-glass route if the identity provider is down or misconfigured, so keep at least one owner whose password you can use.",
	],
	confirmLabel: "Require single sign-on",
} as const;

export const ENFORCE_OFF_CONFIRMATION = {
	title: "Stop requiring single sign-on?",
	body: [
		"Members can sign in with their password or passkey again, alongside the identity provider.",
	],
	confirmLabel: "Stop requiring it",
} as const;

export interface SsoHint {
	id: string;
	at: string;
	ok: boolean;
	text: string;
}

function metaString(metadata: unknown, key: string): string | null {
	if (typeof metadata !== "object" || metadata === null) return null;
	const value = (metadata as Record<string, unknown>)[key];
	return typeof value === "string" ? value : null;
}

/**
 * The recent single sign-on logins and failures out of audit entries, newest first. Entries of other login methods
 * are dropped. A failure carries the same sentence the person saw on the sign-in page.
 */
export function ssoHints(
	entries: readonly AuditEntry[],
	providers: readonly Pick<SsoProviderDto, "id" | "name">[],
	limit = 6,
): SsoHint[] {
	const names = new Map(providers.map((p) => [p.id, p.name]));
	const hints: SsoHint[] = [];
	for (const e of entries) {
		if (metaString(e.metadata, "method") !== "sso") continue;
		const providerId = metaString(e.metadata, "providerId");
		const provider = providerId
			? (names.get(providerId) ?? "a removed provider")
			: "an unknown provider";
		if (e.action === "auth.login") {
			hints.push({
				id: e.id,
				at: e.ts,
				ok: true,
				text: `${e.actorLabel ?? "Someone"} signed in through ${provider}.`,
			});
		} else if (e.action === "auth.login_failed") {
			const reason = ssoErrorMessage(metaString(e.metadata, "reason") ?? "error");
			hints.push({
				id: e.id,
				at: e.ts,
				ok: false,
				text: `Sign-in through ${provider} failed. ${reason ?? ""}`.trim(),
			});
		}
	}
	return hints.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

/** Linked-account row text. */
export function linkedLabel(item: { linked: boolean; email: string | null }): string {
	return item.linked ? `Linked as ${item.email ?? "your account"}` : "Not linked";
}
