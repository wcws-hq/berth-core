import { z } from "zod";
import { HOSTNAME_RE, hostname, routePath, SECRET_NAME_RE } from "./patterns";

/**
 * Structured routing extras of a service: redirects, basic auth and the shape of delivered certificates.
 * Nothing here is raw proxy configuration. Every value is validated against a strict character set and the
 * drivers render it through serialized YAML or objects, never string concatenation.
 */

export const MAX_REDIRECTS = 16;
export const MAX_BASIC_AUTH_USERS = 32;
export const MAX_CERTIFICATES = 32;
export const REDIRECT_TARGET_MAX = 2048;
/** Router priority of redirect routers: above the rule-length priority of any ordinary domain router. */
export const REDIRECT_ROUTER_PRIORITY = 10_000;
/**
 * Router priority of wildcard domains: below the rule-length priority of any ordinary host router, so a host that has
 * its own domain always wins over a wildcard that also matches it.
 */
export const WILDCARD_ROUTER_PRIORITY = 10;

export const WWW_REDIRECTS = ["none", "to-www", "to-root"] as const;
export const WwwRedirectSchema = z.enum(WWW_REDIRECTS);
export type WwwRedirect = z.infer<typeof WwwRedirectSchema>;

/* ------------------------------------------------------------------ redirect targets */

export type RedirectTarget = {
	scheme: "http" | "https";
	host: string;
	/** Explicit port, or null for the scheme default. */
	port: number | null;
	/** Always starts with `/`. */
	path: string;
	/** Query string including the leading `?`, or null. */
	query: string | null;
};

/**
 * Whole-URL grammar for a redirect target. No credentials (`@` cannot appear before the path), no fragment,
 * no `$` (it is special in the proxy's replacement syntax), no quotes, backticks, whitespace or backslashes.
 */
const TARGET_RE =
	/^(https?):\/\/([a-z0-9][a-z0-9.-]*)(?::([0-9]{1,5}))?(\/[A-Za-z0-9._~!*+,;=:@%/-]*)?(\?[A-Za-z0-9._~!*+,;=:@%/?&-]*)?$/;

export function parseRedirectTarget(raw: string): RedirectTarget | string {
	if (raw.length > REDIRECT_TARGET_MAX) return "must be at most 2048 characters";
	if (raw.includes("@") && /^https?:\/\/[^/?]*@/i.test(raw)) {
		return "must not contain credentials";
	}
	const m = TARGET_RE.exec(raw);
	if (!m) {
		return "must be an http or https URL with a plain hostname, an optional port and path, and no credentials, fragment or special characters";
	}
	const host = m[2] ?? "";
	if (!HOSTNAME_RE.test(host)) return "must have a valid hostname";
	const port = m[3] === undefined ? null : Number(m[3]);
	if (port !== null && (port < 1 || port > 65535)) return "must have a port between 1 and 65535";
	return {
		scheme: m[1] === "https" ? "https" : "http",
		host,
		port,
		path: m[4] ?? "/",
		query: m[5] ?? null,
	};
}

/** Lowercases the scheme and host (the only case-insensitive parts) so `HTTPS://Example.COM/x` is accepted. */
function lowercaseOrigin(raw: string): string {
	const m = /^([A-Za-z]+:\/\/[^/?]*)(.*)$/s.exec(raw);
	return m ? `${(m[1] ?? "").toLowerCase()}${m[2] ?? ""}` : raw;
}

export const RedirectTargetSchema = z
	.string()
	.trim()
	.transform(lowercaseOrigin)
	.superRefine((value, ctx) => {
		const parsed = parseRedirectTarget(value);
		if (typeof parsed === "string") ctx.addIssue({ code: "custom", message: parsed });
	});

export const RedirectSchema = z.object({
	/** Host the rule applies to. Omitted: every domain host of the service. */
	fromHost: hostname.optional(),
	/** Path prefix the rule applies to. Omitted: the whole host. */
	fromPath: routePath.optional(),
	toUrl: RedirectTargetSchema,
	/** 301 when true, 302 otherwise. */
	permanent: z.boolean().default(true),
	/** Append the part of the request path after `fromPath` (and the query string) to `toUrl`. */
	preservePath: z.boolean().default(false),
});
export type Redirect = z.infer<typeof RedirectSchema>;

/* ------------------------------------------------------------------ effective redirects */

type RouteDomain = { host: string; path: string; https: boolean };

/** One concrete rule: a single host, a path prefix and a literal destination. */
export type EffectiveRedirect = {
	/** Index into `spec.redirects`, or `www` for rules generated from `wwwRedirect`. */
	origin: number | "www";
	fromHost: string;
	fromPath: string;
	toUrl: string;
	permanent: boolean;
	preservePath: boolean;
	/** True when the rule must also answer on the https entrypoint. */
	secure: boolean;
};

const IPV4_HOST_RE = /^[0-9]+(\.[0-9]+){3}$/;

function trimTrailingSlash(path: string): string {
	return path === "/" ? "" : path;
}

/**
 * Expands `redirects` and `wwwRedirect` into concrete (host, path prefix) rules. Both drivers and the policy use
 * this one function so what is validated is exactly what is rendered.
 */
export function effectiveRedirects(spec: {
	redirects: readonly Redirect[];
	wwwRedirect: WwwRedirect;
	domains: readonly RouteDomain[];
}): EffectiveRedirect[] {
	const out: EffectiveRedirect[] = [];
	const anyHttps = spec.domains.some((d) => d.https);
	const hosts = [...new Set(spec.domains.map((d) => d.host))];
	spec.redirects.forEach((r, index) => {
		const fromHosts = r.fromHost === undefined ? hosts : [r.fromHost];
		for (const fromHost of fromHosts) {
			const own = spec.domains.filter((d) => d.host === fromHost);
			out.push({
				origin: index,
				fromHost,
				fromPath: r.fromPath ?? "/",
				toUrl: r.toUrl,
				permanent: r.permanent,
				preservePath: r.preservePath,
				secure: own.length > 0 ? own.some((d) => d.https) : anyHttps,
			});
		}
	});
	if (spec.wwwRedirect === "none") return out;
	const seen = new Set<string>();
	for (const d of spec.domains) {
		if (IPV4_HOST_RE.test(d.host) || d.host === "localhost") continue;
		const isWww = d.host.startsWith("www.");
		// The canonical form is the domain itself; the other variant is redirected to it.
		const counterpart =
			spec.wwwRedirect === "to-www"
				? isWww
					? d.host.slice(4)
					: undefined
				: isWww
					? undefined
					: `www.${d.host}`;
		if (!counterpart || !HOSTNAME_RE.test(counterpart)) continue;
		const key = `${counterpart}|${d.path}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			origin: "www",
			fromHost: counterpart,
			fromPath: d.path,
			toUrl: `${d.https ? "https" : "http"}://${d.host}${trimTrailingSlash(d.path)}`,
			permanent: true,
			preservePath: true,
			secure: d.https,
		});
	}
	return out;
}

/** Whether a request for `host` + `path` is matched by the rule. */
function ruleMatches(rule: EffectiveRedirect, host: string, path: string): boolean {
	return rule.fromHost === host && path.startsWith(rule.fromPath);
}

/** Indices (into `rules`) of every rule that is part of a redirect cycle, including a rule that targets itself. */
export function findRedirectLoops(rules: readonly EffectiveRedirect[]): number[] {
	const targets = rules.map((r) => {
		const t = parseRedirectTarget(r.toUrl);
		return typeof t === "string" ? undefined : t;
	});
	const edges = rules.map((rule, i) => {
		const t = targets[i];
		if (!t) return [] as number[];
		const next: number[] = [];
		rules.forEach((other, j) => {
			if (other.fromHost !== t.host) return;
			// With `preservePath` the suffix after the prefix is arbitrary, so a rule on a deeper path may match too.
			const matches =
				ruleMatches(other, t.host, t.path) ||
				(rule.preservePath && other.fromPath.startsWith(t.path));
			if (matches) next.push(j);
		});
		return next;
	});
	// Strongly connected components (Tarjan): a rule is in a loop when its component has more than one rule
	// or the rule points at itself.
	const index = new Array<number>(rules.length).fill(-1);
	const low = new Array<number>(rules.length).fill(0);
	const onStack = new Array<boolean>(rules.length).fill(false);
	const stack: number[] = [];
	const inLoop: number[] = [];
	let counter = 0;
	const connect = (v: number): void => {
		index[v] = counter;
		low[v] = counter;
		counter += 1;
		stack.push(v);
		onStack[v] = true;
		for (const w of edges[v] ?? []) {
			if (index[w] === -1) {
				connect(w);
				low[v] = Math.min(low[v] ?? 0, low[w] ?? 0);
			} else if (onStack[w]) {
				low[v] = Math.min(low[v] ?? 0, index[w] ?? 0);
			}
		}
		if (low[v] !== index[v]) return;
		const component: number[] = [];
		for (;;) {
			const w = stack.pop();
			if (w === undefined) break;
			onStack[w] = false;
			component.push(w);
			if (w === v) break;
		}
		const first = component[0];
		if (component.length > 1 || (first !== undefined && (edges[first] ?? []).includes(first))) {
			inLoop.push(...component);
		}
	};
	for (let v = 0; v < rules.length; v++) if (index[v] === -1) connect(v);
	return inLoop.sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ basic auth */

export const BASIC_AUTH_USERNAME_RE = /^[A-Za-z0-9._@+-]{1,64}$/;
/** An htpasswd-compatible bcrypt hash: `$2a$`, `$2b$` or `$2y$`, cost 04 to 31, 53 characters of payload. */
export const BCRYPT_HASH_RE = /^\$2[aby]\$(0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/;

const uniqueUsernames = (users: readonly { username: string }[]): boolean =>
	new Set(users.map((u) => u.username)).size === users.length;

export const BasicAuthSchema = z.object({
	users: z
		.array(
			z.object({
				username: z
					.string()
					.regex(BASIC_AUTH_USERNAME_RE, "letters, digits and . _ @ + - (max 64)"),
				/** Environment secret holding the password; it is hashed at deploy time and never leaves the control plane. */
				secretName: z.string().regex(SECRET_NAME_RE),
			}),
		)
		.min(1)
		.max(MAX_BASIC_AUTH_USERS)
		.refine(uniqueUsernames, "usernames must be unique"),
});
export type BasicAuth = z.infer<typeof BasicAuthSchema>;

/** What an agent receives: the same users with a bcrypt hash instead of the secret reference. */
export const HashedBasicAuthSchema = z.object({
	users: z
		.array(
			z.object({
				username: z.string().regex(BASIC_AUTH_USERNAME_RE),
				hash: z.string().regex(BCRYPT_HASH_RE, "must be a bcrypt hash"),
			}),
		)
		.min(1)
		.max(MAX_BASIC_AUTH_USERS)
		.refine(uniqueUsernames, "usernames must be unique"),
});
export type HashedBasicAuth = z.infer<typeof HashedBasicAuthSchema>;

/* ------------------------------------------------------------------ certificates */

const PEM_CERT_RE =
	/^(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?)+$/;
const PEM_KEY_RE =
	/^-----BEGIN (?:RSA |EC )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END (?:RSA |EC )?PRIVATE KEY-----\r?\n?$/;
export const CERT_PEM_MAX = 64 * 1024;
export const KEY_PEM_MAX = 16 * 1024;

export const CertificatePemSchema = z
	.string()
	.max(CERT_PEM_MAX)
	.regex(PEM_CERT_RE, "must be a PEM certificate chain");
export const PrivateKeyPemSchema = z
	.string()
	.max(KEY_PEM_MAX)
	.regex(PEM_KEY_RE, "must be an unencrypted PEM private key");

/** A certificate delivered to a node. The key only travels inside the signed apply payload. */
export const DeliveredCertificateSchema = z.object({
	id: z.string().min(1).max(64),
	certificatePem: CertificatePemSchema,
	privateKeyPem: PrivateKeyPemSchema,
});
export type DeliveredCertificate = z.infer<typeof DeliveredCertificateSchema>;
