import { z } from "zod";
import { HOSTNAME_RE, port, SLUG_RE } from "./patterns";

/**
 * Uptime monitoring contracts: the check definition the control plane stores, the probe a node agent runs for it
 * (`probe.run`) and the pure judgement both sides apply to an HTTP answer, so a check means the same thing from
 * either vantage point.
 */

export const UPTIME_CHECK_TYPES = ["http", "tcp", "tls-expiry"] as const;
export type UptimeCheckType = (typeof UPTIME_CHECK_TYPES)[number];

/** `control-plane` fetches from the API (public hosts only); `node` asks an agent, which sees the node's own network. */
export const UPTIME_VANTAGES = ["control-plane", "node"] as const;
export type UptimeVantage = (typeof UPTIME_VANTAGES)[number];

/** The confirmed state of a check. `maintenance` is derived from a window and never stored on the check. */
export const UPTIME_STATES = ["unknown", "up", "degraded", "down"] as const;
export type UptimeState = (typeof UPTIME_STATES)[number];

export const UPTIME_INTERVAL_MIN_SEC = 30;
export const UPTIME_INTERVAL_MAX_SEC = 3600;
export const UPTIME_INTERVAL_DEFAULT_SEC = 60;
export const UPTIME_TIMEOUT_MAX_SEC = 30;
export const UPTIME_TIMEOUT_DEFAULT_SEC = 10;
export const UPTIME_RETRIES_MAX = 5;
export const UPTIME_RETRIES_DEFAULT = 2;
export const UPTIME_TLS_WARN_DEFAULT_DAYS = 14;
export const UPTIME_TLS_CRITICAL_DEFAULT_DAYS = 3;
/** Most checks one organization can have: each one is probed on a timer for ever. */
export const MAX_UPTIME_CHECKS_PER_ORG = 200;
/** An HTTP answer is read up to this many bytes; a keyword is searched for in that much. */
export const PROBE_MAX_BODY_BYTES = 512 * 1024;
/** Same-host https redirects a check follows when it is allowed to follow any. */
export const PROBE_MAX_REDIRECTS = 3;

export const DEFAULT_EXPECT_STATUS = "200-399";

export type StatusRange = { from: number; to: number };

/**
 * `"200-299,301,404"` as ranges, or null when it is not a list of HTTP status codes (100 to 599) and ranges. At most
 * ten entries, so a check cannot carry a novel in its definition.
 */
export function parseStatusExpectation(text: string): StatusRange[] | null {
	const parts = text.split(",").map((p) => p.trim());
	if (parts.length === 0 || parts.length > 10) return null;
	const ranges: StatusRange[] = [];
	for (const part of parts) {
		const match = /^(\d{3})(?:-(\d{3}))?$/.exec(part);
		if (!match?.[1]) return null;
		const from = Number(match[1]);
		const to = match[2] === undefined ? from : Number(match[2]);
		if (from < 100 || to > 599 || from > to) return null;
		ranges.push({ from, to });
	}
	return ranges;
}

const ExpectStatus = z
	.string()
	.trim()
	.max(64)
	.refine((v) => parseStatusExpectation(v) !== null, {
		message: 'must be status codes and ranges such as "200-299,301"',
	});

const CheckHost = z
	.string()
	.trim()
	.toLowerCase()
	.regex(HOSTNAME_RE, "must be a host name or an IPv4 address");

const HTTP_URL_MAX = 2048;

const HttpUrl = z
	.string()
	.trim()
	.max(HTTP_URL_MAX)
	.refine(
		(value) => {
			try {
				const url = new URL(value);
				return (
					(url.protocol === "https:" || url.protocol === "http:") &&
					url.username === "" &&
					url.password === "" &&
					url.hostname !== ""
				);
			} catch {
				return false;
			}
		},
		{ message: "must be an http or https URL without credentials" },
	);

export const HttpCheckConfigSchema = z
	.object({
		type: z.literal("http"),
		url: HttpUrl,
		method: z.enum(["GET", "HEAD"]).default("GET"),
		/** Status codes and ranges that count as healthy. */
		expectStatus: ExpectStatus.default(DEFAULT_EXPECT_STATUS),
		/** Text the body must contain (`present`) or must not contain (`absent`). Needs GET. */
		keyword: z.string().trim().min(1).max(200).nullable().default(null),
		keywordMode: z.enum(["present", "absent"]).default("present"),
		/** Off by default. When on, only https redirects to the same host are followed (up to three). */
		followRedirects: z.boolean().default(false),
		verifyTls: z.boolean().default(true),
	})
	.refine((c) => c.keyword === null || c.method === "GET", {
		message: "A keyword needs the GET method: HEAD has no body to search.",
		path: ["keyword"],
	});
export type HttpCheckConfig = z.infer<typeof HttpCheckConfigSchema>;

export const TcpCheckConfigSchema = z.object({
	type: z.literal("tcp"),
	host: CheckHost,
	port,
});
export type TcpCheckConfig = z.infer<typeof TcpCheckConfigSchema>;

export const TlsExpiryCheckConfigSchema = z.object({
	type: z.literal("tls-expiry"),
	host: CheckHost,
	port: port.default(443),
});
export type TlsExpiryCheckConfig = z.infer<typeof TlsExpiryCheckConfigSchema>;

export const CheckConfigSchema = z.discriminatedUnion("type", [
	HttpCheckConfigSchema,
	TcpCheckConfigSchema,
	TlsExpiryCheckConfigSchema,
]);
export type CheckConfig = z.infer<typeof CheckConfigSchema>;

/** What a node answers to `probe.run`. `error` is a short generic reason, never a response body. */
export const ProbeResultSchema = z.object({
	ok: z.boolean(),
	statusCode: z.number().int().min(0).max(999).optional(),
	latencyMs: z.number().int().min(0),
	error: z.string().max(300).optional(),
	/** Whole days until the TLS certificate the target presented expires (negative once expired). */
	tlsDaysLeft: z.number().int().optional(),
});
export type ProbeResult = z.infer<typeof ProbeResultSchema>;

const DAY_MS = 86_400_000;

/** Whole days from `now` until `expiresAt` (rounded down, negative after expiry), or null for an unreadable date. */
export function tlsDaysLeft(expiresAt: string, now: Date): number | null {
	const at = Date.parse(expiresAt);
	return Number.isNaN(at) ? null : Math.floor((at - now.getTime()) / DAY_MS);
}

/**
 * Judge an HTTP answer against a check. The messages are the only text a failed expectation produces and they
 * carry nothing from the target except the status code the target itself returned.
 */
export function judgeHttpAnswer(
	config: Pick<HttpCheckConfig, "expectStatus" | "keyword" | "keywordMode">,
	answer: { status: number; body: string },
): { ok: true } | { ok: false; error: string } {
	const ranges = parseStatusExpectation(config.expectStatus) ?? [];
	if (!ranges.some((r) => answer.status >= r.from && answer.status <= r.to)) {
		return { ok: false, error: `Unexpected status ${answer.status}.` };
	}
	if (config.keyword !== null) {
		const found = answer.body.includes(config.keyword);
		if (config.keywordMode === "present" && !found) {
			return { ok: false, error: "The expected text was not found in the response." };
		}
		if (config.keywordMode === "absent" && found) {
			return { ok: false, error: "Text that must be absent was found in the response." };
		}
	}
	return { ok: true };
}

/**
 * Judge the certificate a TLS peer presented: expired or not trusted is a failure that still reports the days left,
 * so the page can say how long it has been wrong.
 */
export function judgeTlsPeer(
	peer: { expiresAt: string; authorized: boolean },
	now: Date,
): { ok: true; tlsDaysLeft: number } | { ok: false; error: string; tlsDaysLeft?: number } {
	const days = tlsDaysLeft(peer.expiresAt, now);
	if (days === null) return { ok: false, error: "The certificate has no readable expiry." };
	if (days < 0) return { ok: false, error: "The certificate has expired.", tlsDaysLeft: days };
	if (!peer.authorized) {
		return { ok: false, error: "The TLS certificate could not be verified.", tlsDaysLeft: days };
	}
	return { ok: true, tlsDaysLeft: days };
}

/** Public status page slugs: lowercase, 3 to 48 characters, and none of the words the app itself uses. */
export const STATUS_SLUG_MIN = 3;
export const RESERVED_STATUS_SLUGS: ReadonlySet<string> = new Set([
	"admin",
	"api",
	"app",
	"assets",
	"atom",
	"auth",
	"feed",
	"health",
	"healthz",
	"hooks",
	"invite",
	"login",
	"new",
	"readyz",
	"rss",
	"setup",
	"sign-in",
	"signin",
	"static",
	"status",
	"system",
	"www",
]);

export const StatusSlugSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(STATUS_SLUG_MIN)
	.max(48)
	.regex(SLUG_RE, "lowercase letters, digits and dashes")
	.refine((s) => !RESERVED_STATUS_SLUGS.has(s), { message: "This address is reserved." });

export const MAX_STATUS_GROUPS = 12;
export const MAX_STATUS_COMPONENTS = 60;
export const STATUS_HISTORY_DAYS_DEFAULT = 30;
export const STATUS_HISTORY_DAYS_MAX = 90;
/** Days of uptime bars shown on a status page. */
export const STATUS_BAR_DAYS = 90;

export const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
/** What an incident does to the components it names on a status page. */
export const INCIDENT_IMPACTS = ["degraded", "down"] as const;
export type IncidentImpact = (typeof INCIDENT_IMPACTS)[number];
export const INCIDENT_KINDS = ["auto", "manual"] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

/** Overall and per-component state on a status page. */
export const PUBLIC_STATES = [
	"operational",
	"degraded",
	"outage",
	"maintenance",
	"unknown",
] as const;
export type PublicState = (typeof PUBLIC_STATES)[number];

export type DayPoint = { date: string; state: PublicState; uptime: number | null };

/**
 * 90 days of bar as three small values instead of 90 objects: the first date, one letter per day and the uptime of each
 * day. A page with sixty components stays a fraction of the size it would be as objects.
 */
export type PackedDays = { start: string; states: string; uptimes: (number | null)[] };

const STATE_LETTER: Record<PublicState, string> = {
	operational: "o",
	degraded: "d",
	outage: "x",
	maintenance: "m",
	unknown: "u",
};

export function packDays(days: readonly DayPoint[]): PackedDays {
	return {
		start: days[0]?.date ?? "",
		states: days.map((d) => STATE_LETTER[d.state]).join(""),
		uptimes: days.map((d) => d.uptime),
	};
}

export function unpackDays(packed: PackedDays): DayPoint[] {
	const first = Date.parse(`${packed.start}T00:00:00Z`);
	return [...packed.states].map((letter, i) => ({
		date: Number.isNaN(first) ? "" : new Date(first + i * 86_400_000).toISOString().slice(0, 10),
		state: PUBLIC_STATES.find((s) => STATE_LETTER[s] === letter) ?? "unknown",
		uptime: packed.uptimes[i] ?? null,
	}));
}
