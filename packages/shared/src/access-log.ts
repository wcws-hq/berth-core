import { z } from "zod";

const isControl = (code: number): boolean => code < 0x20 || code === 0x7f;
const hasControlChars = (s: string): boolean => [...s].some((c) => isControl(c.charCodeAt(0)));

/** Records one `access.log` event may carry. */
export const ACCESS_BATCH_MAX = 500;
/** A longer line is not an access log record and is ignored without parsing. */
export const ACCESS_LINE_MAX_BYTES = 16 * 1024;
export const ACCESS_PATH_MAX = 1024;
/** Requests taking longer than an hour are clamped; the figure only feeds latency charts. */
export const ACCESS_DURATION_MAX_MS = 3_600_000;

export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];

/** `2xx`..`5xx`, or null for the 1xx informational range that is never counted. */
export function statusClassOf(status: number): StatusClass | null {
	if (status >= 200 && status < 300) return "2xx";
	if (status >= 300 && status < 400) return "3xx";
	if (status >= 400 && status < 500) return "4xx";
	if (status >= 500 && status < 600) return "5xx";
	return null;
}

/**
 * One finished request as the edge proxy saw it. This is the whole vocabulary: there is no field for
 * headers, cookies, query strings, request or response bodies, user names or the full client address, so
 * none of them can be stored whatever a node sends (unknown keys are dropped when a record is parsed).
 */
export const AccessRecordSchema = z.object({
	/** When the request started, epoch milliseconds. */
	ts: z.number().int().min(0),
	/** Proxy router that matched, without the provider suffix; empty when nothing matched. */
	router: z.string().max(256),
	/** Proxy backend service, without the provider suffix; empty when nothing matched. */
	service: z.string().max(256),
	host: z.string().max(253),
	method: z.string().regex(/^[A-Za-z]{1,16}$/),
	/** Path only: no `?query`, no `#fragment`, no control characters. */
	path: z
		.string()
		.max(ACCESS_PATH_MAX)
		.refine(
			(p) => !p.includes("?") && !p.includes("#") && !hasControlChars(p),
			"the path carries a query, fragment or control character",
		),
	status: z.number().int().min(100).max(599),
	durationMs: z.number().min(0).max(ACCESS_DURATION_MAX_MS),
	bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
	/** The client address cut to a network: IPv4 /24, IPv6 /48. Empty when unknown. */
	clientIp: z.string().max(45),
});
export type AccessRecord = z.infer<typeof AccessRecordSchema>;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_MAPPED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;

/** Hextets of an IPv6 address (zone and brackets removed), or null when it is not one. */
function ipv6Hextets(ip: string): string[] | null {
	const [head, tail, extra] = ip.split("::");
	if (extra !== undefined) return null;
	const side = (s: string | undefined): string[] | null => {
		if (s === undefined || s === "") return [];
		const parts = s.split(":");
		return parts.every((p) => /^[0-9a-f]{1,4}$/i.test(p)) ? parts : null;
	};
	const left = side(head);
	const right = side(tail);
	if (left === null || right === null) return null;
	if (tail === undefined) return left.length === 8 ? left : null;
	if (left.length + right.length > 7) return null;
	return [...left, ...new Array<string>(8 - left.length - right.length).fill("0"), ...right];
}

/** IPv4 keeps its first three octets (`203.0.113.0`), IPv6 its first three hextets (`2001:db8:1::`). Anything else is dropped. */
export function truncateIp(raw: string): string {
	const ip =
		raw
			.trim()
			.replace(/^\[|\]$/g, "")
			.split("%")[0] ?? "";
	const mapped = IPV4_MAPPED.exec(ip)?.[1];
	const v4 = IPV4.exec(mapped ?? ip);
	if (v4) {
		const octets = v4.slice(1, 5).map(Number);
		return octets.every((o) => o <= 255) ? `${octets[0]}.${octets[1]}.${octets[2]}.0` : "";
	}
	const hextets = ipv6Hextets(ip);
	if (!hextets) return "";
	return `${hextets
		.slice(0, 3)
		.map((h) => Number.parseInt(h, 16).toString(16))
		.join(":")}::`;
}

/** The part of a Traefik `ClientAddr` (`host:port`, `[v6]:port`) that is the host. */
function hostOfAddr(addr: string): string {
	if (addr.startsWith("["))
		return addr.slice(1, addr.indexOf("]") === -1 ? undefined : addr.indexOf("]"));
	const colons = addr.split(":").length - 1;
	return colons === 1 ? (addr.split(":")[0] ?? "") : addr;
}

/** Strip the query and fragment and anything that is not printable, then bound the length. */
export function cleanPath(raw: string): string {
	const cut = raw.split(/[?#]/, 1)[0] ?? "";
	const printable = [...cut].filter((c) => !isControl(c.charCodeAt(0))).join("");
	const path = printable.startsWith("/") ? printable : `/${printable}`;
	return path.slice(0, ACCESS_PATH_MAX);
}

const str = (v: unknown, max: number): string | null =>
	typeof v === "string" ? v.slice(0, max) : null;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** `api@file` becomes `api`; `noop@internal` stays internal and is dropped by the caller. */
const stripProvider = (name: string): string => name.replace(/@[^@]*$/, "");

/**
 * One line of a Traefik JSON access log to an `AccessRecord`, or null when the line is not an access log
 * record (the proxy's own log lines share the stream on Kubernetes). Only the fields named in the schema are
 * read, so header, cookie, user name and query data that a misconfigured proxy emits is never copied.
 */
export function parseTraefikAccessLine(line: string): AccessRecord | null {
	if (line.length > ACCESS_LINE_MAX_BYTES || !line.startsWith("{")) return null;
	let json: unknown;
	try {
		json = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
	const f = json as Record<string, unknown>;
	const status = num(f.DownstreamStatus);
	const method = str(f.RequestMethod, 16);
	if (status === null || method === null) return null;
	const rawRouter = str(f.RouterName, 300) ?? "";
	if (rawRouter.endsWith("@internal")) return null;
	const started = str(f.StartUTC, 64) ?? str(f.time, 64);
	const ts = started === null ? Number.NaN : Date.parse(started);
	const addr = str(f.ClientHost, 64) ?? hostOfAddr(str(f.ClientAddr, 100) ?? "");
	const candidate = {
		ts: Number.isFinite(ts) ? ts : Date.now(),
		router: stripProvider(rawRouter).slice(0, 256),
		service: stripProvider(str(f.ServiceName, 300) ?? "").slice(0, 256),
		host: (str(f.RequestHost, 253) ?? "").toLowerCase(),
		method,
		path: cleanPath(str(f.RequestPath, 4096) ?? "/"),
		status,
		// Traefik reports nanoseconds.
		durationMs: Math.min(ACCESS_DURATION_MAX_MS, Math.max(0, (num(f.Duration) ?? 0) / 1e6)),
		bytes: Math.max(0, Math.round(num(f.DownstreamContentSize) ?? 0)),
		clientIp: truncateIp(addr),
	};
	const parsed = AccessRecordSchema.safeParse(candidate);
	return parsed.success ? parsed.data : null;
}
