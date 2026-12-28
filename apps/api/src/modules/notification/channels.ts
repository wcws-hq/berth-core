import { AppError, type NotificationChannelKind } from "@wcws/shared";
import { z } from "zod";
import { assertSafeUrlSyntax } from "../../safe-fetch";

/*
 * Channel settings as the API accepts them, and how they split into what is stored in the clear
 * (`config`) and what is envelope encrypted (`secret`). The schema below is also the shape the sender
 * works with ("runtime"): a stored channel is rebuilt by joining the two halves and parsing again.
 */

const SLACK_HOSTS: readonly string[] = ["hooks.slack.com", "hooks.slack-gov.com"];
const DISCORD_HOSTS: readonly string[] = [
	"discord.com",
	"ptb.discord.com",
	"canary.discord.com",
	"discordapp.com",
];
/**
 * The hosts Microsoft documents for Teams incoming webhooks and Workflows: the tenant specific names under
 * `webhook.office.com` (Office 365 connectors), `logic.azure.com` (Workflows) and `environment.api.powerplatform.com`
 * (Power Automate), and the older connector address `outlook.office.com`. Not the whole of `office.com` or
 * `microsoft.com`, where anyone's page or tenant could host an address that passes.
 */
const TEAMS_SUFFIXES: readonly string[] = [
	".webhook.office.com",
	".logic.azure.com",
	".environment.api.powerplatform.com",
];
const TEAMS_HOSTS: readonly string[] = ["outlook.office.com"];

const isTeamsWebhookHost = (host: string): boolean =>
	TEAMS_HOSTS.includes(host) || TEAMS_SUFFIXES.some((s) => host.endsWith(s));

const parsedUrl = (value: string): URL | null => (URL.canParse(value) ? new URL(value) : null);

const webUrl = z
	.string()
	.trim()
	.max(2048)
	.refine((v) => {
		const url = parsedUrl(v);
		return url !== null && (url.protocol === "https:" || url.protocol === "http:");
	}, "Enter an http or https URL.")
	.refine((v) => {
		const url = parsedUrl(v);
		return url !== null && url.username === "" && url.password === "";
	}, "The URL must not contain a username or password.");

const providerUrl = (what: string, ok: (url: URL) => boolean) =>
	webUrl.refine((v) => {
		const url = parsedUrl(v);
		return url !== null && url.protocol === "https:" && ok(url);
	}, `That is not a ${what} webhook URL.`);

const baseUrl = webUrl
	.refine((v) => {
		const url = parsedUrl(v);
		return url !== null && url.search === "" && url.hash === "";
	}, "Use the base URL without a query or fragment.")
	.transform((v) => v.replace(/\/+$/, ""));

const hostName = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/, "Enter a host name or IPv4 address.");

const emailAddress = z.email().max(254);
const optionalSecret = z.string().max(1024).optional();

export const ChannelSettingsSchema = z
	.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("slack"),
			webhookUrl: providerUrl(
				"Slack",
				(u) =>
					SLACK_HOSTS.includes(u.hostname) &&
					(u.pathname.startsWith("/services/") || u.pathname.startsWith("/triggers/")),
			),
		}),
		z.object({
			kind: z.literal("discord"),
			webhookUrl: providerUrl(
				"Discord",
				(u) => DISCORD_HOSTS.includes(u.hostname) && u.pathname.startsWith("/api/webhooks/"),
			),
		}),
		z.object({
			kind: z.literal("teams"),
			webhookUrl: providerUrl("Microsoft Teams", (u) => isTeamsWebhookHost(u.hostname)),
		}),
		z.object({
			kind: z.literal("telegram"),
			botToken: z
				.string()
				.trim()
				.regex(/^\d{5,16}:[A-Za-z0-9_-]{30,60}$/, "That does not look like a Telegram bot token."),
			chatId: z
				.string()
				.trim()
				.regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$/, "Use a numeric chat id or an @channelname."),
		}),
		z.object({
			kind: z.literal("email"),
			host: hostName,
			port: z.number().int().min(1).max(65535),
			encryption: z.enum(["starttls", "tls", "none"]),
			/** Required to send without encryption. Credentials are then refused: they would cross the network in the clear. */
			allowInsecure: z.boolean().optional(),
			username: z.string().trim().max(256).optional(),
			password: optionalSecret,
			from: emailAddress,
			to: z.array(emailAddress).min(1).max(10),
		}),
		z.object({
			kind: z.literal("gotify"),
			baseUrl,
			token: z.string().trim().min(6).max(256),
		}),
		z.object({
			kind: z.literal("ntfy"),
			baseUrl,
			topic: z
				.string()
				.trim()
				.regex(/^[A-Za-z0-9_-]{1,64}$/, "Use letters, digits, - and _ (at most 64)."),
			token: z.string().trim().max(256).optional(),
		}),
		z.object({
			kind: z.literal("webhook"),
			url: webUrl,
			/** Signs every request: HMAC-SHA256 over `<timestamp>.<body>`. */
			secret: z.string().min(16, "Use at least 16 characters.").max(256),
		}),
	])
	.superRefine((value, ctx) => {
		if (value.kind !== "email") return;
		if (value.encryption === "none") {
			if (value.allowInsecure !== true) {
				ctx.addIssue({
					code: "custom",
					path: ["allowInsecure"],
					message: "Sending without TLS needs an explicit opt-in.",
				});
			}
			if (value.password) {
				ctx.addIssue({
					code: "custom",
					path: ["password"],
					message:
						"A password is never sent without TLS. Use STARTTLS or TLS, or remove the password.",
				});
			}
		}
	});
export type ChannelSettings = z.infer<typeof ChannelSettingsSchema>;

/** Keys of each kind that are encrypted at rest. Everything else is stored as readable config. */
const SECRET_KEYS: Record<NotificationChannelKind, readonly string[]> = {
	slack: ["webhookUrl"],
	discord: ["webhookUrl"],
	teams: ["webhookUrl"],
	telegram: ["botToken"],
	email: ["password"],
	gotify: ["token"],
	ntfy: ["token"],
	webhook: ["url", "secret"],
};

/** Credentials that stay tied to the host they were created for: changing the host demands them again. */
const BOUND_CREDENTIALS: Record<NotificationChannelKind, readonly string[]> = {
	slack: [],
	discord: [],
	teams: [],
	telegram: [],
	email: ["password"],
	gotify: ["token"],
	ntfy: ["token"],
	webhook: ["secret"],
};

/** Fields whose update patch may only carry what the form can edit; `kind` never changes. */
const PATCH_SHAPES = {
	slack: z.object({ webhookUrl: z.string().max(2048) }),
	discord: z.object({ webhookUrl: z.string().max(2048) }),
	teams: z.object({ webhookUrl: z.string().max(2048) }),
	telegram: z.object({ botToken: z.string().max(256), chatId: z.string().max(64) }),
	email: z.object({
		host: z.string().max(253),
		port: z.number().int(),
		encryption: z.enum(["starttls", "tls", "none"]),
		allowInsecure: z.boolean(),
		username: z.string().max(256),
		password: z.string().max(1024),
		from: z.string().max(254),
		to: z.array(z.string().max(254)).max(10),
	}),
	gotify: z.object({ baseUrl: z.string().max(2048), token: z.string().max(256) }),
	ntfy: z.object({
		baseUrl: z.string().max(2048),
		topic: z.string().max(64),
		token: z.string().max(256),
	}),
	webhook: z.object({ url: z.string().max(2048), secret: z.string().max(256) }),
} as const;

/**
 * An edit: only the fields being changed. An empty string for an optional credential removes it; a credential
 * that is left out keeps its stored value.
 */
export const ChannelPatchSchema = z.discriminatedUnion("kind", [
	PATCH_SHAPES.slack.partial().extend({ kind: z.literal("slack") }),
	PATCH_SHAPES.discord.partial().extend({ kind: z.literal("discord") }),
	PATCH_SHAPES.teams.partial().extend({ kind: z.literal("teams") }),
	PATCH_SHAPES.telegram.partial().extend({ kind: z.literal("telegram") }),
	PATCH_SHAPES.email.partial().extend({ kind: z.literal("email") }),
	PATCH_SHAPES.gotify.partial().extend({ kind: z.literal("gotify") }),
	PATCH_SHAPES.ntfy.partial().extend({ kind: z.literal("ntfy") }),
	PATCH_SHAPES.webhook.partial().extend({ kind: z.literal("webhook") }),
]);
export type ChannelPatch = z.infer<typeof ChannelPatchSchema>;

type Json = Record<string, unknown>;

const dropUndefined = (o: Json): Json =>
	Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));

/** Split validated settings into readable config and the plaintext of the encrypted blob. */
export function splitSettings(settings: ChannelSettings): { config: Json; secret: Json } {
	const secretKeys = SECRET_KEYS[settings.kind];
	const config: Json = {};
	const secret: Json = {};
	for (const [key, value] of Object.entries(settings)) {
		if (key === "kind") continue;
		(secretKeys.includes(key) ? secret : config)[key] = value;
	}
	const cleanSecret = dropUndefined(secret);
	return {
		config: {
			...dropUndefined(config),
			boundHost: targetHost(settings),
			secretsSet: Object.keys(cleanSecret).sort(),
		},
		secret: cleanSecret,
	};
}

/** Rebuild settings from the two stored halves. Throws when stored data no longer parses. */
export function joinSettings(
	kind: NotificationChannelKind,
	config: Json,
	secret: Json,
): ChannelSettings {
	const { boundHost: _bound, secretsSet: _set, ...rest } = config;
	const parsed = ChannelSettingsSchema.safeParse({ ...rest, ...secret, kind });
	if (!parsed.success) {
		throw new AppError("INTERNAL", "The stored settings of this channel are not readable.");
	}
	return parsed.data;
}

/** host:port the settings send to; the credentials are bound to it. */
export function targetHost(settings: ChannelSettings): string {
	switch (settings.kind) {
		case "slack":
		case "discord":
		case "teams":
			return new URL(settings.webhookUrl).host;
		case "telegram":
			return "api.telegram.org";
		case "email":
			return `${settings.host}:${settings.port}`;
		case "gotify":
		case "ntfy":
			return new URL(settings.baseUrl).host;
		case "webhook":
			return new URL(settings.url).host;
	}
}

/** The settings after applying an edit; the result still has to pass `ChannelSettingsSchema`. */
export function applyPatch(current: ChannelSettings, patch: ChannelPatch): unknown {
	const { kind: _kind, ...fields } = patch;
	const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
	const merged: Json = { ...current, ...defined };
	// "" removes an optional credential; the schema treats the missing key as absent.
	for (const key of ["username", "password", "token"]) {
		if (merged[key] === "") delete merged[key];
	}
	return merged;
}

/**
 * A stored credential must never follow a changed host. When the target host changes, every bound credential the
 * channel holds has to be supplied again in the same edit.
 */
export function assertCredentialsStayBound(
	current: ChannelSettings,
	next: ChannelSettings,
	patch: ChannelPatch,
): void {
	if (targetHost(current) === targetHost(next)) return;
	const supplied = patch as Record<string, unknown>;
	const held = current as Record<string, unknown>;
	const missing = BOUND_CREDENTIALS[current.kind].filter(
		(key) => typeof held[key] === "string" && held[key] !== "" && supplied[key] === undefined,
	);
	if (missing.length > 0) {
		throw new AppError(
			"BAD_REQUEST",
			`The host changed, so the stored ${missing.join(" and ")} cannot be reused. Enter it again (or clear it).`,
		);
	}
}

/**
 * Checks that depend on the organization policy. Provider webhooks (Slack, Discord, Teams) and Telegram are
 * public services and never allowed to point at a private address; the self-hosted kinds are, when the policy opts in.
 */
export function assertTargetAllowed(settings: ChannelSettings, allowPrivate: boolean): void {
	switch (settings.kind) {
		case "slack":
		case "discord":
		case "teams":
			assertSafeUrlSyntax(new URL(settings.webhookUrl));
			return;
		case "telegram":
			return;
		case "email":
			assertSafeUrlSyntax(new URL(`https://${settings.host}`), { allowPrivate });
			return;
		case "gotify":
		case "ntfy": {
			const url = new URL(settings.baseUrl);
			assertSafeUrlSyntax(url, { allowPrivate, allowHttp: allowPrivate });
			return;
		}
		case "webhook": {
			const url = new URL(settings.url);
			assertSafeUrlSyntax(url, { allowPrivate, allowHttp: allowPrivate });
			return;
		}
	}
}

/** Strings that must never appear in logs or delivery history for this channel. */
export function secretsOf(settings: ChannelSettings): string[] {
	const out = new Set<string>();
	const record = settings as Record<string, unknown>;
	for (const key of SECRET_KEYS[settings.kind]) {
		const value = record[key];
		if (typeof value !== "string" || value === "") continue;
		out.add(value);
		const url = parsedUrl(value);
		if (url) {
			for (const part of url.pathname.split("/")) if (part.length >= 6) out.add(part);
			if (url.search.length > 1) out.add(url.search.slice(1));
		}
	}
	if (settings.kind === "telegram") out.add(settings.botToken.split(":")[1] ?? "");
	out.delete("");
	return [...out];
}

/** The non-secret settings the edit form shows. */
export type PublicSettings = {
	chatId?: string;
	host?: string;
	port?: number;
	encryption?: "starttls" | "tls" | "none";
	allowInsecure?: boolean;
	username?: string;
	from?: string;
	to?: string[];
	baseUrl?: string;
	topic?: string;
};

export function publicSettings(config: Json): PublicSettings {
	const str = (k: string): string | undefined =>
		typeof config[k] === "string" ? (config[k] as string) : undefined;
	const encryption = str("encryption");
	const to = Array.isArray(config.to) ? config.to.filter((v) => typeof v === "string") : undefined;
	return {
		...(str("chatId") ? { chatId: str("chatId") } : {}),
		...(str("host") ? { host: str("host") } : {}),
		...(typeof config.port === "number" ? { port: config.port } : {}),
		...(encryption === "starttls" || encryption === "tls" || encryption === "none"
			? { encryption }
			: {}),
		...(typeof config.allowInsecure === "boolean" ? { allowInsecure: config.allowInsecure } : {}),
		...(str("username") ? { username: str("username") } : {}),
		...(str("from") ? { from: str("from") } : {}),
		...(to ? { to } : {}),
		...(str("baseUrl") ? { baseUrl: str("baseUrl") } : {}),
		...(str("topic") ? { topic: str("topic") } : {}),
	};
}
