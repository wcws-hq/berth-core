import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import {
	NOTIFICATION_EVENTS,
	type NotificationChannelKind,
	type NotificationDeliveryStatus,
	type NotificationEvent,
} from "@wcws/shared";
import { z } from "zod";

/* Pure model for Settings > Notifications: form state to API input, validation and wording. The API
 * stays the authority; the rules below mirror apps/api/src/modules/notification/channels.ts so most
 * mistakes are caught before a request is made. */

type Outputs = inferRouterOutputs<AppRouter>["notification"];
type Inputs = inferRouterInputs<AppRouter>["notification"];

/** Straight from the API, so a contract change fails the typecheck here. */
export type ChannelDto = Outputs["channel"]["list"]["items"][number];
export type RuleDto = Outputs["rule"]["list"]["items"][number];
export type DeliveryDto = Outputs["delivery"]["list"]["items"][number];
export type ChannelSettingsInput = Inputs["channel"]["create"]["settings"];
type ChannelSettingsPatch = NonNullable<Inputs["channel"]["update"]["settings"]>;
type RuleCreateInput = Inputs["rule"]["create"];
export type RuleUpdateInput = Inputs["rule"]["update"];

/* ------------------------------------------------------------ channel kinds */

export interface ChannelKindInfo {
	label: string;
	description: string;
	/** Runs on infrastructure the organization controls, so the private-target policy applies. */
	selfHosted: boolean;
}

export const CHANNEL_KIND_INFO: Record<NotificationChannelKind, ChannelKindInfo> = {
	slack: {
		label: "Slack",
		description: "Post to a channel with an incoming webhook.",
		selfHosted: false,
	},
	discord: {
		label: "Discord",
		description: "Post to a channel with a webhook.",
		selfHosted: false,
	},
	telegram: {
		label: "Telegram",
		description: "Send through a bot to a chat or channel.",
		selfHosted: false,
	},
	teams: {
		label: "Microsoft Teams",
		description: "Post with a Workflows or connector webhook.",
		selfHosted: false,
	},
	email: { label: "Email", description: "Send mail through your SMTP server.", selfHosted: true },
	gotify: { label: "Gotify", description: "Push to your Gotify server.", selfHosted: true },
	ntfy: { label: "ntfy", description: "Publish to an ntfy topic.", selfHosted: true },
	webhook: {
		label: "Webhook",
		description: "POST signed JSON to any HTTP endpoint.",
		selfHosted: true,
	},
};

export const kindLabel = (kind: string): string =>
	kind in CHANNEL_KIND_INFO ? CHANNEL_KIND_INFO[kind as NotificationChannelKind].label : kind;

export const isSelfHostedKind = (kind: NotificationChannelKind): boolean =>
	CHANNEL_KIND_INFO[kind].selfHosted;

/** Credentials that stay tied to the host they were created for (BOUND_CREDENTIALS in the API). */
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

export const WEBHOOK_SIGNATURE_NOTE =
	"The receiver verifies the header x-wcws-signature: sha256=<hex>, which is HMAC-SHA256 with this secret over <x-wcws-timestamp>.<raw body>.";

/* ------------------------------------------------------------- channel form */

export type Encryption = "starttls" | "tls" | "none";

export const ENCRYPTION_OPTIONS: readonly { value: Encryption; label: string }[] = [
	{ value: "starttls", label: "STARTTLS" },
	{ value: "tls", label: "TLS" },
	{ value: "none", label: "None" },
];

const DEFAULT_PORT: Record<Encryption, number> = { starttls: 587, tls: 465, none: 25 };
const DEFAULT_PORTS: ReadonlySet<string> = new Set(Object.values(DEFAULT_PORT).map(String));

/** Switching encryption moves the port along, but only while it still holds a stock value. */
export function portForEncryption(port: string, next: Encryption): string {
	const current = port.trim();
	return current === "" || DEFAULT_PORTS.has(current) ? String(DEFAULT_PORT[next]) : port;
}

export const MAX_RECIPIENTS = 10;

export interface ChannelFormValues {
	name: string;
	kind: NotificationChannelKind;
	/** Slack, Discord and Teams. */
	webhookUrl: string;
	botToken: string;
	chatId: string;
	host: string;
	port: string;
	encryption: Encryption;
	allowInsecure: boolean;
	username: string;
	password: string;
	/** Edit only: send an empty password so the stored one is removed. */
	clearPassword: boolean;
	from: string;
	/** One input row per address; blank rows are ignored. */
	recipients: string[];
	baseUrl: string;
	token: string;
	/** Edit only: send an empty token so the stored one is removed. */
	clearToken: boolean;
	topic: string;
	/** Generic webhook target. */
	url: string;
	secret: string;
}

type ChannelField = Exclude<keyof ChannelFormValues, "kind">;
/** `""` is a form-wide message. */
export type ChannelFormErrors = Partial<Record<ChannelField | "", string>>;

export function emptyChannelForm(kind: NotificationChannelKind): ChannelFormValues {
	return {
		name: "",
		kind,
		webhookUrl: "",
		botToken: "",
		chatId: "",
		host: "",
		port: String(DEFAULT_PORT.starttls),
		encryption: "starttls",
		allowInsecure: false,
		username: "",
		password: "",
		clearPassword: false,
		from: "",
		recipients: [""],
		baseUrl: kind === "ntfy" ? "https://ntfy.sh" : "",
		token: "",
		clearToken: false,
		topic: "",
		url: "",
		secret: "",
	};
}

/** The edit form: public settings are filled in, credentials stay empty because the API never returns them. */
export function channelToForm(channel: ChannelDto): ChannelFormValues {
	const s = channel.settings;
	const base = emptyChannelForm(channel.kind);
	return {
		...base,
		name: channel.name,
		chatId: s.chatId ?? "",
		host: s.host ?? "",
		port: s.port === undefined ? base.port : String(s.port),
		encryption: s.encryption ?? base.encryption,
		allowInsecure: s.allowInsecure ?? false,
		username: s.username ?? "",
		from: s.from ?? "",
		recipients: s.to && s.to.length > 0 ? [...s.to] : [""],
		baseUrl: s.baseUrl ?? "",
		topic: s.topic ?? "",
	};
}

/** Random signing secret for a webhook channel: 32 random bytes as 64 hex characters. */
export function generateWebhookSecret(
	bytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------------------------------------------------------- channel checks */

const SLACK_HOSTS: readonly string[] = ["hooks.slack.com", "hooks.slack-gov.com"];
const DISCORD_HOSTS: readonly string[] = [
	"discord.com",
	"ptb.discord.com",
	"canary.discord.com",
	"discordapp.com",
];
const TEAMS_SUFFIXES: readonly string[] = [
	".webhook.office.com",
	".office.com",
	".logic.azure.com",
	".powerplatform.com",
	".microsoft.com",
];
const HOST_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const TELEGRAM_TOKEN = /^\d{5,16}:[A-Za-z0-9_-]{30,60}$/;
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$/;
const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const emailSchema = z.email().max(254);

const parsedUrl = (value: string): URL | null => (URL.canParse(value) ? new URL(value) : null);

/** host[:port] of a URL the way the API binds credentials to it, or null when it does not parse. */
function urlHost(value: string): string | null {
	return parsedUrl(value.trim())?.host ?? null;
}

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

function webUrlError(raw: string): string | null {
	if (raw.length > 2048) return "At most 2048 characters.";
	const url = parsedUrl(raw);
	if (url === null || (url.protocol !== "https:" && url.protocol !== "http:"))
		return "Enter an http or https URL.";
	if (url.username !== "" || url.password !== "")
		return "The URL must not contain a username or password.";
	return null;
}

function providerUrlError(raw: string, what: string, ok: (url: URL) => boolean): string | null {
	const base = webUrlError(raw);
	if (base) return base;
	const url = parsedUrl(raw);
	return url !== null && url.protocol === "https:" && ok(url)
		? null
		: `That is not a ${what} webhook URL.`;
}

function baseUrlError(raw: string): string | null {
	if (raw === "") return "Enter the server address, for example https://ntfy.example.com.";
	const base = webUrlError(raw);
	if (base) return base;
	const url = parsedUrl(raw);
	return url !== null && url.search === "" && url.hash === ""
		? null
		: "Use the base URL without a query or fragment.";
}

const SLACK_OK = (u: URL) =>
	SLACK_HOSTS.includes(u.hostname) &&
	(u.pathname.startsWith("/services/") || u.pathname.startsWith("/triggers/"));
const DISCORD_OK = (u: URL) =>
	DISCORD_HOSTS.includes(u.hostname) && u.pathname.startsWith("/api/webhooks/");
const TEAMS_OK = (u: URL) => TEAMS_SUFFIXES.some((s) => u.hostname.endsWith(s));

/** Credentials the stored channel holds that are bound to its host (names as the API lists them). */
function heldBound(channel: ChannelDto): string[] {
	return BOUND_CREDENTIALS[channel.kind].filter((key) => channel.credentials.includes(key));
}

/** True when the edit points the channel at a different host:port than the one its credentials belong to. */
function hostChanged(values: ChannelFormValues, channel: ChannelDto): boolean {
	switch (values.kind) {
		case "email":
			return `${values.host.trim().toLowerCase()}:${Number(values.port)}` !== channel.host;
		case "gotify":
		case "ntfy": {
			const host = urlHost(values.baseUrl);
			return host !== null && host !== channel.host;
		}
		case "webhook": {
			if (values.url.trim() === "") return false;
			const host = urlHost(values.url);
			return host !== null && host !== channel.host;
		}
		default:
			return false;
	}
}

/**
 * Stored credentials the user has to enter again (or remove) because the host changed. A password is
 * never needed when the email channel switches to no encryption: it is dropped instead.
 */
export function credentialsToReenter(
	values: ChannelFormValues,
	channel: ChannelDto | undefined,
): ("password" | "token" | "secret")[] {
	if (!channel || !hostChanged(values, channel)) return [];
	return heldBound(channel).filter(
		(key): key is "password" | "token" | "secret" =>
			(key === "password" && values.encryption !== "none") || key === "token" || key === "secret",
	);
}

function recipientRows(values: ChannelFormValues): string[] {
	return values.recipients.map((r) => r.trim()).filter((r) => r !== "");
}

export function validateChannelForm(
	values: ChannelFormValues,
	channel?: ChannelDto,
): ChannelFormErrors {
	const errors: ChannelFormErrors = {};
	const editing = channel !== undefined;
	const name = values.name.trim();
	if (name === "") errors.name = "Give the channel a name.";
	else if (name.length > 64) errors.name = "At most 64 characters.";

	const reenter = credentialsToReenter(values, channel);

	switch (values.kind) {
		case "slack":
		case "discord":
		case "teams": {
			const raw = values.webhookUrl.trim();
			const what =
				values.kind === "slack"
					? "Slack"
					: values.kind === "discord"
						? "Discord"
						: "Microsoft Teams";
			const ok =
				values.kind === "slack" ? SLACK_OK : values.kind === "discord" ? DISCORD_OK : TEAMS_OK;
			if (raw === "") {
				if (!editing) errors.webhookUrl = "Paste the webhook URL.";
			} else {
				const problem = providerUrlError(raw, what, ok);
				if (problem) errors.webhookUrl = problem;
			}
			break;
		}
		case "telegram": {
			const token = values.botToken.trim();
			if (token === "") {
				if (!editing) errors.botToken = "Enter the bot token from BotFather.";
			} else if (!TELEGRAM_TOKEN.test(token)) {
				errors.botToken = "That does not look like a Telegram bot token.";
			}
			const chat = values.chatId.trim();
			if (chat === "") errors.chatId = "Enter the chat id or @channelname.";
			else if (!TELEGRAM_CHAT.test(chat))
				errors.chatId = "Use a numeric chat id or an @channelname.";
			break;
		}
		case "email": {
			const host = values.host.trim().toLowerCase();
			if (host === "") errors.host = "Enter the SMTP host.";
			else if (!HOST_NAME.test(host)) errors.host = "Enter a host name or IPv4 address.";
			const port = values.port.trim();
			if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
				errors.port = "Use a port from 1 to 65535.";
			if (values.encryption === "none" && !values.allowInsecure)
				errors.allowInsecure = "Confirm that you want to send without encryption.";
			if (values.username.trim().length > 256) errors.username = "At most 256 characters.";
			if (values.password.length > 1024) errors.password = "At most 1024 characters.";
			else if (reenter.includes("password") && values.password === "" && !values.clearPassword)
				errors.password = "The server changed, so enter the password again or remove it.";
			const from = values.from.trim();
			if (from === "") errors.from = "Enter the sender address.";
			else if (!emailSchema.safeParse(from).success) errors.from = "Enter a valid email address.";
			const to = recipientRows(values);
			const badRecipient = to.find((r) => !emailSchema.safeParse(r).success);
			if (to.length === 0) errors.recipients = "Add at least one recipient.";
			else if (to.length > MAX_RECIPIENTS)
				errors.recipients = `At most ${MAX_RECIPIENTS} recipients.`;
			else if (badRecipient) errors.recipients = `"${badRecipient}" is not a valid email address.`;
			break;
		}
		case "gotify": {
			const problem = baseUrlError(values.baseUrl.trim());
			if (problem) errors.baseUrl = problem;
			const token = values.token.trim();
			if (token === "") {
				if (!editing) errors.token = "Enter the application token.";
				else if (reenter.includes("token"))
					errors.token = "The server changed, so enter the application token again.";
			} else if (token.length < 6 || token.length > 256) {
				errors.token = "The token is 6 to 256 characters.";
			}
			break;
		}
		case "ntfy": {
			const problem = baseUrlError(values.baseUrl.trim());
			if (problem) errors.baseUrl = problem;
			if (!NTFY_TOPIC.test(values.topic.trim()))
				errors.topic = "Use letters, digits, - and _ (at most 64).";
			const token = values.token.trim();
			if (token.length > 256) errors.token = "At most 256 characters.";
			else if (token === "" && reenter.includes("token") && !values.clearToken)
				errors.token = "The server changed, so enter the access token again or remove it.";
			break;
		}
		case "webhook": {
			const url = values.url.trim();
			if (url === "") {
				if (!editing) errors.url = "Enter the URL that should receive the notifications.";
			} else {
				const problem = webUrlError(url);
				if (problem) errors.url = problem;
			}
			if (values.secret === "") {
				if (!editing) errors.secret = "Add a signing secret, or generate one.";
				else if (reenter.includes("secret"))
					errors.secret =
						"The URL host changed, so enter the signing secret again. Generate makes a new one.";
			} else if (values.secret.length < 16) errors.secret = "Use at least 16 characters.";
			else if (values.secret.length > 256) errors.secret = "At most 256 characters.";
			break;
		}
	}
	return errors;
}

/** Settings for `notification.channel.create`. Call only for a form that passed `validateChannelForm`. */
export function buildChannelSettings(values: ChannelFormValues): ChannelSettingsInput {
	switch (values.kind) {
		case "slack":
		case "discord":
		case "teams":
			return { kind: values.kind, webhookUrl: values.webhookUrl.trim() };
		case "telegram":
			return { kind: "telegram", botToken: values.botToken.trim(), chatId: values.chatId.trim() };
		case "email": {
			const username = values.username.trim();
			const insecure = values.encryption === "none";
			return {
				kind: "email",
				host: values.host.trim().toLowerCase(),
				port: Number(values.port),
				encryption: values.encryption,
				...(insecure ? { allowInsecure: true } : {}),
				...(username !== "" ? { username } : {}),
				...(!insecure && values.password !== "" ? { password: values.password } : {}),
				from: values.from.trim(),
				to: recipientRows(values),
			};
		}
		case "gotify":
			return {
				kind: "gotify",
				baseUrl: values.baseUrl.trim(),
				token: values.token.trim(),
			};
		case "ntfy": {
			const token = values.token.trim();
			return {
				kind: "ntfy",
				baseUrl: values.baseUrl.trim(),
				topic: values.topic.trim(),
				...(token !== "" ? { token } : {}),
			};
		}
		case "webhook":
			return { kind: "webhook", url: values.url.trim(), secret: values.secret };
	}
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((v, i) => v === b[i]);

/** Settings patch holding only what changed; credentials are sent only when typed or removed. */
function buildSettingsPatch(
	values: ChannelFormValues,
	channel: ChannelDto,
): ChannelSettingsPatch | null {
	const s = channel.settings;
	const held = (key: string) => channel.credentials.includes(key);
	switch (values.kind) {
		case "slack":
		case "discord":
		case "teams": {
			const url = values.webhookUrl.trim();
			return url !== "" ? { kind: values.kind, webhookUrl: url } : null;
		}
		case "telegram": {
			const token = values.botToken.trim();
			const chat = values.chatId.trim();
			const patch = {
				...(token !== "" ? { botToken: token } : {}),
				...(chat !== (s.chatId ?? "") ? { chatId: chat } : {}),
			};
			return Object.keys(patch).length > 0 ? { kind: "telegram", ...patch } : null;
		}
		case "email": {
			const host = values.host.trim().toLowerCase();
			const port = Number(values.port);
			const insecure = values.encryption === "none" && values.allowInsecure;
			const username = values.username.trim();
			const from = values.from.trim();
			const to = recipientRows(values);
			// No encryption never carries a password, so a stored one has to go in the same edit.
			const dropPassword =
				held("password") && (values.encryption === "none" || values.clearPassword);
			const patch = {
				...(host !== (s.host ?? "") ? { host } : {}),
				...(port !== s.port ? { port } : {}),
				...(values.encryption !== s.encryption ? { encryption: values.encryption } : {}),
				...(insecure !== (s.allowInsecure ?? false) ? { allowInsecure: insecure } : {}),
				...(username !== (s.username ?? "") ? { username } : {}),
				...(dropPassword
					? { password: "" }
					: values.encryption !== "none" && values.password !== ""
						? { password: values.password }
						: {}),
				...(from !== (s.from ?? "") ? { from } : {}),
				...(!sameList(to, s.to ?? []) ? { to } : {}),
			};
			return Object.keys(patch).length > 0 ? { kind: "email", ...patch } : null;
		}
		case "gotify": {
			const baseUrl = stripTrailingSlashes(values.baseUrl.trim());
			const token = values.token.trim();
			const patch = {
				...(baseUrl !== (s.baseUrl ?? "") ? { baseUrl } : {}),
				...(token !== "" ? { token } : {}),
			};
			return Object.keys(patch).length > 0 ? { kind: "gotify", ...patch } : null;
		}
		case "ntfy": {
			const baseUrl = stripTrailingSlashes(values.baseUrl.trim());
			const topic = values.topic.trim();
			const token = values.token.trim();
			const patch = {
				...(baseUrl !== (s.baseUrl ?? "") ? { baseUrl } : {}),
				...(topic !== (s.topic ?? "") ? { topic } : {}),
				...(token !== "" ? { token } : values.clearToken && held("token") ? { token: "" } : {}),
			};
			return Object.keys(patch).length > 0 ? { kind: "ntfy", ...patch } : null;
		}
		case "webhook": {
			const url = values.url.trim();
			const patch = {
				...(url !== "" ? { url } : {}),
				...(values.secret !== "" ? { secret: values.secret } : {}),
			};
			return Object.keys(patch).length > 0 ? { kind: "webhook", ...patch } : null;
		}
	}
}

export interface ChannelPatch {
	name?: string;
	settings?: ChannelSettingsPatch;
}

/** What `notification.channel.update` needs besides the id. Empty means nothing changed. */
export function buildChannelPatch(channel: ChannelDto, values: ChannelFormValues): ChannelPatch {
	const name = values.name.trim();
	const settings = buildSettingsPatch(values, channel);
	return {
		...(name !== channel.name ? { name } : {}),
		...(settings ? { settings } : {}),
	};
}

const FORM_FIELDS: ReadonlySet<string> = new Set<ChannelField>([
	"name",
	"webhookUrl",
	"botToken",
	"chatId",
	"host",
	"port",
	"encryption",
	"allowInsecure",
	"username",
	"password",
	"clearPassword",
	"from",
	"recipients",
	"baseUrl",
	"token",
	"clearToken",
	"topic",
	"url",
	"secret",
]);

/** Server field errors (`settings.webhookUrl`, `settings.to.2`, `name`) as form field errors. */
export function channelServerErrors(errors: Record<string, string>): ChannelFormErrors {
	const out: ChannelFormErrors = {};
	for (const [path, message] of Object.entries(errors)) {
		const parts = path.split(".");
		const field = parts[0] === "settings" ? parts[1] : parts[0];
		const key = field === "to" ? "recipients" : (field ?? "");
		const target: ChannelField | "" = FORM_FIELDS.has(key) ? (key as ChannelField) : "";
		out[target] ??= message;
	}
	return out;
}

/* ------------------------------------------------------------------ events */

export interface EventInfo {
	label: string;
	description: string;
}

/** Typed over every event so a new `NOTIFICATION_EVENTS` entry fails the typecheck until it has wording. */
export const EVENT_INFO: Record<NotificationEvent, EventInfo> = {
	"deployment.succeeded": {
		label: "Deployment succeeded",
		description: "A deployment finished and the new version is live.",
	},
	"deployment.failed": {
		label: "Deployment failed",
		description: "A build, image pull or rollout did not complete.",
	},
	"deployment.rolled_back": {
		label: "Deployment rolled back",
		description: "A service went back to an earlier revision.",
	},
	"canary.step": {
		label: "Canary moved to a new step",
		description: "A canary rollout started a step and now receives a larger share of traffic.",
	},
	"canary.promoted": {
		label: "Canary promoted",
		description:
			"A canary passed its traffic checks, or a person promoted it, and now serves everything.",
	},
	"canary.aborted": {
		label: "Canary rolled back",
		description: "A canary broke its error or latency limits, or a person rolled it back.",
	},
	"autoscale.scaled": {
		label: "Service scaled",
		description: "The autoscaler, or a person, changed how many replicas a service runs.",
	},
	"autoscale.slept": {
		label: "Service fell asleep",
		description: "A service had no requests for its idle time and was scaled to zero.",
	},
	"autoscale.woke": {
		label: "Service woke up",
		description: "A sleeping service started again after a request, a person or a deployment.",
	},
	"backup.succeeded": {
		label: "Backup succeeded",
		description: "A database or volume backup finished and was stored.",
	},
	"backup.failed": {
		label: "Backup failed",
		description: "A database or volume backup could not be completed.",
	},
	"restore.succeeded": {
		label: "Restore succeeded",
		description: "A database or volume restore finished.",
	},
	"restore.failed": {
		label: "Restore failed",
		description: "A database or volume restore could not be completed.",
	},
	"node.offline": {
		label: "Node went offline",
		description: "A server or cluster stopped reporting in.",
	},
	"node.online": {
		label: "Node came back online",
		description: "A server or cluster that was offline is reporting again.",
	},
	"node.resource_threshold": {
		label: "Node resource limit crossed",
		description: "CPU, memory or disk stayed above your limit for the time you set.",
	},
	"service.unhealthy": {
		label: "Service unhealthy",
		description: "A running service started failing its health checks.",
	},
	"schedule.failed": {
		label: "Scheduled job failed",
		description: "A cron job of a service exited with an error or timed out.",
	},
	"certificate.expiring": {
		label: "Certificate expiring",
		description:
			"An uploaded certificate is close to its expiry date. It belongs to the organization, so project and service scopes do not apply.",
	},
	"uptime.down": {
		label: "Check went down",
		description:
			"An uptime check failed enough times in a row to be confirmed down. Checks inside a maintenance window do not alert.",
	},
	"uptime.up": {
		label: "Check recovered",
		description: "A check that was down answered correctly again, and how long it was down.",
	},
	"uptime.degraded": {
		label: "Check is slow",
		description:
			"A check kept answering correctly but slower than its latency limit for several runs.",
	},
	"uptime.cert_expiring": {
		label: "Check certificate expiring",
		description:
			"The TLS certificate an uptime check sees is close to expiry (warning, then critical, then expired).",
	},
	"cleanup.completed": {
		label: "Server cleanup finished",
		description:
			"An automatic or manual cleanup of a server removed unused images, containers or volumes.",
	},
	"cleanup.failed": {
		label: "Server cleanup failed",
		description: "A cleanup of a server could not be completed.",
	},
	"update.available": {
		label: "Update available",
		description:
			"A newer signed release of Berth was found. It belongs to the instance, so project and service scopes do not apply.",
	},
	"update.agent_failed": {
		label: "Agent update failed",
		description:
			"A server did not take the automatic update of its agent and kept the old one. The other servers wait until someone has looked.",
	},
};

export interface EventGroup {
	id: string;
	label: string;
	events: readonly NotificationEvent[];
}

export const EVENT_GROUPS: readonly EventGroup[] = [
	{
		id: "deployments",
		label: "Deployments",
		events: ["deployment.succeeded", "deployment.failed", "deployment.rolled_back"],
	},
	{
		id: "canary",
		label: "Canary rollouts",
		events: ["canary.step", "canary.promoted", "canary.aborted"],
	},
	{ id: "backups", label: "Backups", events: ["backup.succeeded", "backup.failed"] },
	{ id: "restores", label: "Restores", events: ["restore.succeeded", "restore.failed"] },
	{
		id: "scaling",
		label: "Scaling",
		events: ["autoscale.scaled", "autoscale.slept", "autoscale.woke"],
	},
	{
		id: "nodes",
		label: "Nodes",
		events: ["node.offline", "node.online", "node.resource_threshold"],
	},
	{ id: "services", label: "Services", events: ["service.unhealthy"] },
	{ id: "schedules", label: "Schedules", events: ["schedule.failed"] },
	{ id: "certificates", label: "Certificates", events: ["certificate.expiring"] },
	{
		id: "uptime",
		label: "Uptime checks",
		events: ["uptime.down", "uptime.up", "uptime.degraded", "uptime.cert_expiring"],
	},
	{ id: "cleanup", label: "Cleanup", events: ["cleanup.completed", "cleanup.failed"] },
	{ id: "updates", label: "Updates", events: ["update.available", "update.agent_failed"] },
];

const isNotificationEvent = (value: string): value is NotificationEvent =>
	Object.hasOwn(EVENT_INFO, value);

/** Label for an event name as stored; `test` is the message a channel test sends. */
export function eventLabel(event: string): string {
	if (isNotificationEvent(event)) return EVENT_INFO[event].label;
	return event === "test" ? "Test message" : event;
}

/** Keep the selection in the canonical order of `NOTIFICATION_EVENTS`. */
const inCanonicalOrder = (selected: ReadonlySet<string>): NotificationEvent[] =>
	NOTIFICATION_EVENTS.filter((e) => selected.has(e));

export function toggleEvents(
	current: readonly string[],
	toggled: readonly NotificationEvent[],
	on: boolean,
): NotificationEvent[] {
	const next = new Set(current);
	for (const event of toggled) {
		if (on) next.add(event);
		else next.delete(event);
	}
	return inCanonicalOrder(next);
}

/** `true`, `false`, or `"indeterminate"` for a group checkbox. */
export function groupState(
	selected: readonly string[],
	group: EventGroup,
): boolean | "indeterminate" {
	const count = group.events.filter((e) => selected.includes(e)).length;
	if (count === 0) return false;
	return count === group.events.length ? true : "indeterminate";
}

/** "Deployment failed", "Backup failed and Restore failed", or "5 events". */
export function eventsSummary(events: readonly string[]): string {
	if (events.length === 0) return "No events";
	if (events.length === 1) return eventLabel(events[0] ?? "");
	if (events.length === 2)
		return `${eventLabel(events[0] ?? "")} and ${eventLabel(events[1] ?? "")}`;
	return `${events.length} events`;
}

export const needsThresholds = (events: readonly string[]): boolean =>
	events.includes("node.resource_threshold");

/* ------------------------------------------------------------------- rules */

export type ScopeMode = "all" | "selected";

export interface RuleFormValues {
	name: string;
	events: NotificationEvent[];
	scopeMode: ScopeMode;
	projectIds: string[];
	serviceIds: string[];
	cpu: string;
	memory: string;
	disk: string;
	minutes: string;
	enabled: boolean;
}

type RuleField = "name" | "events" | "scope" | "thresholds" | "cpu" | "memory" | "disk" | "minutes";
/** `""` is a form-wide message. */
export type RuleFormErrors = Partial<Record<RuleField | "", string>>;

const MAX_SCOPE_ITEMS = 100;
const DEFAULT_THRESHOLDS = { cpu: "90", memory: "90", disk: "90", minutes: "10" } as const;

export function emptyRuleForm(): RuleFormValues {
	return {
		name: "",
		events: [],
		scopeMode: "all",
		projectIds: [],
		serviceIds: [],
		...DEFAULT_THRESHOLDS,
		enabled: true,
	};
}

export function ruleToForm(rule: RuleDto): RuleFormValues {
	const t = rule.thresholds;
	const selected = rule.scope.projectIds.length + rule.scope.serviceIds.length > 0;
	return {
		name: rule.name,
		events: inCanonicalOrder(new Set(rule.events)),
		scopeMode: selected ? "selected" : "all",
		projectIds: [...rule.scope.projectIds],
		serviceIds: [...rule.scope.serviceIds],
		cpu: t ? (t.cpuPercent === null ? "" : String(t.cpuPercent)) : DEFAULT_THRESHOLDS.cpu,
		memory: t
			? t.memoryPercent === null
				? ""
				: String(t.memoryPercent)
			: DEFAULT_THRESHOLDS.memory,
		disk: t ? (t.diskPercent === null ? "" : String(t.diskPercent)) : DEFAULT_THRESHOLDS.disk,
		minutes: t ? String(t.minutes) : DEFAULT_THRESHOLDS.minutes,
		enabled: rule.enabled,
	};
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Blank means "not limited" and becomes null. */
function parsePercent(raw: string, label: string): Parsed<number | null> {
	const text = raw.trim();
	if (text === "") return { ok: true, value: null };
	const n = Number(text);
	if (!/^\d+$/.test(text) || n < 1 || n > 100)
		return { ok: false, error: `${label} is a whole number from 1 to 100, or empty.` };
	return { ok: true, value: n };
}

function parseMinutes(raw: string): Parsed<number> {
	const text = raw.trim();
	const n = Number(text);
	if (!/^\d+$/.test(text) || n < 1 || n > 1440)
		return { ok: false, error: "Use a whole number of minutes from 1 to 1440." };
	return { ok: true, value: n };
}

export function validateRuleForm(values: RuleFormValues): RuleFormErrors {
	const errors: RuleFormErrors = {};
	const name = values.name.trim();
	if (name === "") errors.name = "Give the rule a name.";
	else if (name.length > 64) errors.name = "At most 64 characters.";
	if (values.events.length === 0) errors.events = "Pick at least one event.";

	if (values.scopeMode === "selected") {
		if (values.projectIds.length === 0 && values.serviceIds.length === 0)
			errors.scope =
				"Pick at least one project or service, or switch to all projects and services.";
		else if (
			values.projectIds.length > MAX_SCOPE_ITEMS ||
			values.serviceIds.length > MAX_SCOPE_ITEMS
		)
			errors.scope = `Pick at most ${MAX_SCOPE_ITEMS} projects and ${MAX_SCOPE_ITEMS} services.`;
	}

	if (needsThresholds(values.events)) {
		const cpu = parsePercent(values.cpu, "CPU");
		const memory = parsePercent(values.memory, "Memory");
		const disk = parsePercent(values.disk, "Disk");
		const minutes = parseMinutes(values.minutes);
		if (!cpu.ok) errors.cpu = cpu.error;
		if (!memory.ok) errors.memory = memory.error;
		if (!disk.ok) errors.disk = disk.error;
		if (!minutes.ok) errors.minutes = minutes.error;
		if (
			cpu.ok &&
			memory.ok &&
			disk.ok &&
			cpu.value === null &&
			memory.value === null &&
			disk.value === null
		)
			errors.thresholds = "Set at least one of the CPU, memory or disk limits.";
	}
	return errors;
}

type Thresholds = NonNullable<RuleCreateInput["thresholds"]>;

/** Thresholds exactly as the API stores them; null when the rule does not watch resources. */
function buildThresholds(values: RuleFormValues): Thresholds | null {
	if (!needsThresholds(values.events)) return null;
	const cpu = parsePercent(values.cpu, "CPU");
	const memory = parsePercent(values.memory, "Memory");
	const disk = parsePercent(values.disk, "Disk");
	const minutes = parseMinutes(values.minutes);
	if (!cpu.ok || !memory.ok || !disk.ok || !minutes.ok) return null;
	return {
		cpuPercent: cpu.value,
		memoryPercent: memory.value,
		diskPercent: disk.value,
		minutes: minutes.value,
	};
}

/** Empty lists mean "everything" on the API side. */
function buildScope(values: RuleFormValues): { projectIds: string[]; serviceIds: string[] } {
	return values.scopeMode === "all"
		? { projectIds: [], serviceIds: [] }
		: { projectIds: [...values.projectIds], serviceIds: [...values.serviceIds] };
}

/** Body of `notification.rule.create` (without the channel id). Call only for a form that passed validation. */
export interface RuleBody {
	name: string;
	events: NotificationEvent[];
	scope: { projectIds: string[]; serviceIds: string[] };
	thresholds: Thresholds | null;
	enabled: boolean;
}

export function buildRuleInput(values: RuleFormValues): RuleBody {
	return {
		name: values.name.trim(),
		events: inCanonicalOrder(new Set(values.events)),
		scope: buildScope(values),
		thresholds: buildThresholds(values),
		enabled: values.enabled,
	};
}

/** Only the rule fields that changed, so an edit never rewrites what the user left alone. */
export function buildRulePatch(rule: RuleDto, values: RuleFormValues): Omit<RuleUpdateInput, "id"> {
	const next = buildRuleInput(values);
	const sameScope =
		sameList([...rule.scope.projectIds].sort(), [...next.scope.projectIds].sort()) &&
		sameList([...rule.scope.serviceIds].sort(), [...next.scope.serviceIds].sort());
	const t = rule.thresholds;
	const sameThresholds =
		t === null || next.thresholds === null
			? t === next.thresholds
			: t.cpuPercent === next.thresholds.cpuPercent &&
				t.memoryPercent === next.thresholds.memoryPercent &&
				t.diskPercent === next.thresholds.diskPercent &&
				t.minutes === next.thresholds.minutes;
	return {
		...(next.name !== rule.name ? { name: next.name } : {}),
		...(!sameList(inCanonicalOrder(new Set(rule.events)), next.events)
			? { events: next.events }
			: {}),
		...(!sameScope ? { scope: next.scope } : {}),
		...(!sameThresholds ? { thresholds: next.thresholds } : {}),
		...(next.enabled !== rule.enabled ? { enabled: next.enabled } : {}),
	};
}

export interface ScopeNames {
	projects?: ReadonlyMap<string, string>;
	services?: ReadonlyMap<string, string>;
}

function scopePart(
	ids: readonly string[],
	noun: string,
	names: ReadonlyMap<string, string> | undefined,
): string | null {
	if (ids.length === 0) return null;
	const known = ids.flatMap((id) => names?.get(id) ?? []);
	const plural = ids.length === 1 ? noun : `${noun}s`;
	if (known.length === ids.length && ids.length <= 2)
		return `${plural.charAt(0).toUpperCase()}${plural.slice(1)} ${known.join(" and ")}`;
	return `${ids.length} ${plural}`;
}

/** "All projects and services", "Project Acme", or "2 projects; 3 services". */
export function scopeSummary(
	scope: { projectIds: readonly string[]; serviceIds: readonly string[] },
	names: ScopeNames = {},
): string {
	const parts = [
		scopePart(scope.projectIds, "project", names.projects),
		scopePart(scope.serviceIds, "service", names.services),
	].filter((p): p is string => p !== null);
	return parts.length === 0 ? "All projects and services" : parts.join("; ");
}

/** Plain sentence for the thresholds of a rule, for example "CPU 90%, disk 85% for 10 min". */
export function thresholdSummary(t: NonNullable<RuleDto["thresholds"]>): string {
	const limits = [
		t.cpuPercent === null ? null : `CPU ${t.cpuPercent}%`,
		t.memoryPercent === null ? null : `memory ${t.memoryPercent}%`,
		t.diskPercent === null ? null : `disk ${t.diskPercent}%`,
	].filter((v): v is string => v !== null);
	return `${limits.join(", ")} for ${t.minutes} min`;
}

/* -------------------------------------------------------------- deliveries */

export type DeliveryTone = "warn" | "info" | "success" | "danger";

export interface DeliveryStatusInfo {
	label: string;
	tone: DeliveryTone;
	/** Still moving: shown with a pulse. */
	live: boolean;
}

export const DELIVERY_STATUS: Record<NotificationDeliveryStatus, DeliveryStatusInfo> = {
	pending: { label: "Pending", tone: "warn", live: false },
	sending: { label: "Sending", tone: "info", live: true },
	succeeded: { label: "Succeeded", tone: "success", live: false },
	failed: { label: "Failed", tone: "danger", live: false },
};

export const DELIVERY_STATUS_OPTIONS: readonly {
	value: NotificationDeliveryStatus;
	label: string;
}[] = (Object.keys(DELIVERY_STATUS) as NotificationDeliveryStatus[]).map((value) => ({
	value,
	label: DELIVERY_STATUS[value].label,
}));

/** Dot for the channel list: the outcome of the newest delivery, or a quiet dot when there is none. */
export function lastDeliveryInfo(last: { status: NotificationDeliveryStatus; at: string } | null): {
	tone: DeliveryTone | "muted";
	label: string;
	live: boolean;
} {
	if (!last) return { tone: "muted", label: "No deliveries yet", live: false };
	const info = DELIVERY_STATUS[last.status];
	return { tone: info.tone, label: `Last delivery: ${info.label.toLowerCase()}`, live: info.live };
}

/** One line for a delivery that has not finished or has failed; null when there is nothing to add. */
export function deliveryNote(d: Pick<DeliveryDto, "status" | "attempts" | "error">): string | null {
	if (d.error) return d.error;
	if (d.status === "pending" && d.attempts > 0) return "Waiting to retry.";
	return null;
}

export interface TestOutcome {
	ok: boolean;
	message: string;
}

/** Inline result of the Test action. The error is already scrubbed of credentials by the API. */
export function testOutcome(result: { ok: boolean; error: string | null }): TestOutcome {
	if (result.ok) return { ok: true, message: "The test message was delivered." };
	return {
		ok: false,
		message: result.error?.trim() || "The provider did not accept the test message.",
	};
}
