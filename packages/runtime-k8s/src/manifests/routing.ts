import type { V1Ingress, V1Secret } from "@kubernetes/client-node";
import {
	AppError,
	BASIC_AUTH_USERNAME_RE,
	BCRYPT_HASH_RE,
	type DesiredWorkload,
	type Domain,
	type EffectiveRedirect,
	effectiveRedirects,
	HOSTNAME_RE,
	parseRedirectTarget,
	REDIRECT_ROUTER_PRIORITY,
	SAFE_ROUTE_PATH_RE,
} from "@wcws/shared";
import type { TraefikObject } from "../api";
import { OBJECT_KIND_LABEL, OBJECT_KINDS, objectLabels, objectNames } from "../names";
import { namespaceOf, refOf } from "./ref";

export const INGRESS_CLASS = "traefik";
const ANN = "traefik.ingress.kubernetes.io";

export type RoutingOptions = {
	/** Name of a Traefik ACME certificate resolver, when the controller has one configured. */
	certResolver?: string;
};

/** Domains are only routed for public workloads. */
export function publicDomains(desired: DesiredWorkload): Domain[] {
	return desired.spec.exposure === "public" ? desired.spec.domains : [];
}

export function buildRedirectMiddleware(desired: DesiredWorkload): TraefikObject | undefined {
	if (!publicDomains(desired).some((d) => d.https)) return undefined;
	const ref = refOf(desired);
	return {
		apiVersion: "traefik.io/v1alpha1",
		kind: "Middleware",
		metadata: {
			name: objectNames.redirectMiddleware(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: { redirectScheme: { scheme: "https", permanent: true } },
	};
}

function middlewareRef(desired: DesiredWorkload, name: string): string {
	return `${namespaceOf(refOf(desired))}-${name}@kubernetescrd`;
}

/* ------------------------------------------------------------------ redirect rules */

/** Redirect rules of the workload; like domains they only exist for public workloads. */
function publicRedirects(desired: DesiredWorkload): EffectiveRedirect[] {
	if (desired.spec.exposure !== "public") return [];
	return effectiveRedirects({
		redirects: desired.spec.redirects,
		wwwRedirect: desired.spec.wwwRedirect,
		domains: desired.spec.domains,
	});
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

function escapeLiteral(literal: string): string {
	return literal.replace(REGEX_META, "\\$&");
}

/**
 * The regex and replacement of one rule, built only from escaped literals. Nothing a user typed reaches the
 * proxy as a pattern: host and path are matched by the router, the regex only strips the matched prefix.
 */
function redirectRegexSpec(rule: EffectiveRedirect): {
	regex: string;
	replacement: string;
	permanent: boolean;
} {
	if (typeof parseRedirectTarget(rule.toUrl) === "string" || rule.toUrl.includes("$")) {
		throw new AppError("BAD_REQUEST", "a redirect target is not an allowed URL");
	}
	if (!SAFE_ROUTE_PATH_RE.test(rule.fromPath) || !HOSTNAME_RE.test(rule.fromHost)) {
		throw new AppError("BAD_REQUEST", "a redirect source is not an allowed host and path");
	}
	const prefix = rule.fromPath === "/" ? "" : rule.fromPath.replace(/\/$/, "");
	const base = rule.toUrl.replace(/\/$/, "");
	return {
		regex: `^https?://[^/]+${escapeLiteral(prefix)}(.*)$`,
		replacement: rule.preservePath ? `${base}\${1}` : rule.toUrl.replaceAll("$", "$$$$"),
		permanent: rule.permanent,
	};
}

export function buildRedirectRuleMiddlewares(desired: DesiredWorkload): TraefikObject[] {
	const ref = refOf(desired);
	return publicRedirects(desired).map((rule, index) => ({
		apiVersion: "traefik.io/v1alpha1",
		kind: "Middleware",
		metadata: {
			name: objectNames.redirectRuleMiddleware(ref, index),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: { redirectRegex: redirectRegexSpec(rule) },
	}));
}

/* ------------------------------------------------------------------ basic auth */

/** Basic auth guards the domain routers, so it only exists while there is a public domain. */
function activeBasicAuth(desired: DesiredWorkload) {
	return publicDomains(desired).length > 0 ? desired.basicAuth : undefined;
}

/** htpasswd file in an Opaque Secret under the key `users`. */
export function buildBasicAuthSecret(desired: DesiredWorkload): V1Secret | undefined {
	const auth = activeBasicAuth(desired);
	if (!auth) return undefined;
	for (const u of auth.users) {
		if (!BASIC_AUTH_USERNAME_RE.test(u.username) || !BCRYPT_HASH_RE.test(u.hash)) {
			throw new AppError(
				"BAD_REQUEST",
				"basic auth users must have a plain username and a bcrypt hash",
			);
		}
	}
	const ref = refOf(desired);
	const htpasswd = `${auth.users.map((u) => `${u.username}:${u.hash}`).join("\n")}\n`;
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: objectNames.basicAuth(ref),
			namespace: namespaceOf(ref),
			labels: { ...objectLabels(ref), [OBJECT_KIND_LABEL]: OBJECT_KINDS.basicAuth },
		},
		type: "Opaque",
		data: { users: Buffer.from(htpasswd, "utf8").toString("base64") },
	};
}

export function buildBasicAuthMiddleware(desired: DesiredWorkload): TraefikObject | undefined {
	if (!activeBasicAuth(desired)) return undefined;
	const ref = refOf(desired);
	return {
		apiVersion: "traefik.io/v1alpha1",
		kind: "Middleware",
		metadata: {
			name: objectNames.basicAuth(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: { basicAuth: { secret: objectNames.basicAuth(ref) } },
	};
}

/** Every Middleware the workload needs; what is not in this list is pruned. */
export function routingMiddlewares(desired: DesiredWorkload): TraefikObject[] {
	return [
		buildRedirectMiddleware(desired),
		...buildRedirectRuleMiddlewares(desired),
		buildBasicAuthMiddleware(desired),
	].filter((m): m is TraefikObject => m !== undefined);
}

/** The https redirect goes before this one in every list, so plain http never prompts for a password. */
function authMiddlewareName(desired: DesiredWorkload): string | undefined {
	return buildBasicAuthMiddleware(desired) ? objectNames.basicAuth(refOf(desired)) : undefined;
}

/* ------------------------------------------------------------------ certificates */

/** TLS Secrets for the delivered certificates that a public https domain references. */
export function buildTlsSecrets(desired: DesiredWorkload): V1Secret[] {
	const ref = refOf(desired);
	const ids = new Set<string>();
	for (const domain of publicDomains(desired)) {
		// Throws for an undelivered certificate and for a certificate on a plain http domain.
		if (domainTlsSecret(desired, domain) && domain.certificateId) ids.add(domain.certificateId);
	}
	return [...ids].flatMap((id): V1Secret[] => {
		const cert = desired.certificates.find((c) => c.id === id);
		if (!cert) return [];
		return [
			{
				apiVersion: "v1",
				kind: "Secret",
				metadata: {
					name: objectNames.tlsSecret(ref, id),
					namespace: namespaceOf(ref),
					labels: { ...objectLabels(ref), [OBJECT_KIND_LABEL]: OBJECT_KINDS.tls },
				},
				type: "kubernetes.io/tls",
				data: {
					"tls.crt": Buffer.from(cert.certificatePem, "utf8").toString("base64"),
					"tls.key": Buffer.from(cert.privateKeyPem, "utf8").toString("base64"),
				},
			},
		];
	});
}

/** Name of the TLS Secret serving a domain, or undefined when the domain uses the ACME resolver. */
function domainTlsSecret(desired: DesiredWorkload, domain: Domain): string | undefined {
	if (domain.certificateId === undefined) return undefined;
	if (!domain.https) throw new AppError("BAD_REQUEST", "a certificate needs an https domain");
	if (!desired.certificates.some((c) => c.id === domain.certificateId)) {
		throw new AppError("BAD_REQUEST", "a domain names a certificate that was not delivered");
	}
	return objectNames.tlsSecret(refOf(desired), domain.certificateId);
}

/**
 * Certificate for a redirect source: the one of the domain that owns the host. A generated www rule has no
 * domain of its own, so it is served with the certificate of the host it redirects to.
 */
function redirectTlsSecret(desired: DesiredWorkload, rule: EffectiveRedirect): string | undefined {
	const target = parseRedirectTarget(rule.toUrl);
	const host = rule.origin === "www" && typeof target !== "string" ? target.host : rule.fromHost;
	const domain = publicDomains(desired).find(
		(d) => d.host === host && d.certificateId !== undefined,
	);
	return domain ? domainTlsSecret(desired, domain) : undefined;
}

/* ------------------------------------------------------------------ ingresses */

function annotate(
	desired: DesiredWorkload,
	annotations: Record<string, string>,
	middlewares: string[],
): Record<string, string> {
	return middlewares.length === 0
		? annotations
		: {
				...annotations,
				[`${ANN}/router.middlewares`]: middlewares.map((m) => middlewareRef(desired, m)).join(","),
			};
}

type IngressInput = {
	name: string;
	host: string;
	path: string;
	port: number;
	tls: boolean;
	secretName?: string;
	annotations: Record<string, string>;
};

function ingressObject(desired: DesiredWorkload, serviceName: string, i: IngressInput): V1Ingress {
	const ref = refOf(desired);
	return {
		apiVersion: "networking.k8s.io/v1",
		kind: "Ingress",
		metadata: {
			name: i.name,
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
			annotations: i.annotations,
		},
		spec: {
			ingressClassName: INGRESS_CLASS,
			...(i.tls
				? { tls: [{ hosts: [i.host], ...(i.secretName ? { secretName: i.secretName } : {}) }] }
				: {}),
			rules: [
				{
					host: i.host,
					http: {
						paths: [
							{
								path: i.path,
								pathType: "Prefix",
								backend: { service: { name: serviceName, port: { number: i.port } } },
							},
						],
					},
				},
			],
		},
	};
}

/**
 * One Ingress per domain and entrypoint. https domains get a websecure/TLS Ingress and a web
 * Ingress that redirects to it; plain domains only get the web one. Basic auth guards all of them.
 */
export function buildIngresses(
	desired: DesiredWorkload,
	serviceName: string,
	opts: RoutingOptions = {},
): V1Ingress[] {
	const ref = refOf(desired);
	const auth = authMiddlewareName(desired);
	const authList = auth ? [auth] : [];
	const out: V1Ingress[] = [];

	publicDomains(desired).forEach((domain, index) => {
		const base = { host: domain.host, path: domain.path, port: domain.port };
		if (domain.https) {
			const secretName = domainTlsSecret(desired, domain);
			out.push(
				ingressObject(desired, serviceName, {
					...base,
					name: objectNames.ingress(ref, index, true),
					tls: true,
					secretName,
					annotations: annotate(
						desired,
						{
							[`${ANN}/router.entrypoints`]: "websecure",
							[`${ANN}/router.tls`]: "true",
							...(!secretName && opts.certResolver
								? { [`${ANN}/router.tls.certresolver`]: opts.certResolver }
								: {}),
						},
						authList,
					),
				}),
				ingressObject(desired, serviceName, {
					...base,
					name: objectNames.ingress(ref, index, false),
					tls: false,
					annotations: annotate(desired, { [`${ANN}/router.entrypoints`]: "web" }, [
						objectNames.redirectMiddleware(ref),
						...authList,
					]),
				}),
			);
		} else {
			out.push(
				ingressObject(desired, serviceName, {
					...base,
					name: objectNames.ingress(ref, index, false),
					tls: false,
					annotations: annotate(desired, { [`${ANN}/router.entrypoints`]: "web" }, authList),
				}),
			);
		}
	});
	return out;
}

/** Port the redirect routers name as backend. The redirect middleware answers first, the backend is never reached. */
function redirectBackendPort(desired: DesiredWorkload): number {
	const port = publicDomains(desired)[0]?.port ?? desired.spec.ports[0]?.container;
	if (port === undefined) {
		throw new AppError("BAD_REQUEST", "redirects need a domain or a port to route through");
	}
	return port;
}

/** Redirect rules as Ingresses with the redirect priority. They carry no basic auth. */
export function buildRedirectIngresses(
	desired: DesiredWorkload,
	serviceName: string,
	opts: RoutingOptions = {},
): V1Ingress[] {
	const ref = refOf(desired);
	const rules = publicRedirects(desired);
	if (rules.length === 0) return [];
	const port = redirectBackendPort(desired);
	const priority = { [`${ANN}/router.priority`]: String(REDIRECT_ROUTER_PRIORITY) };
	return rules.flatMap((rule, index) => {
		const middleware = objectNames.redirectRuleMiddleware(ref, index);
		const base = { host: rule.fromHost, path: rule.fromPath, port };
		const web = ingressObject(desired, serviceName, {
			...base,
			name: objectNames.redirectIngress(ref, index, false),
			tls: false,
			annotations: annotate(desired, { ...priority, [`${ANN}/router.entrypoints`]: "web" }, [
				middleware,
			]),
		});
		if (!rule.secure) return [web];
		const secretName = redirectTlsSecret(desired, rule);
		const secure = ingressObject(desired, serviceName, {
			...base,
			name: objectNames.redirectIngress(ref, index, true),
			tls: true,
			secretName,
			annotations: annotate(
				desired,
				{
					...priority,
					[`${ANN}/router.entrypoints`]: "websecure",
					[`${ANN}/router.tls`]: "true",
					...(!secretName && opts.certResolver
						? { [`${ANN}/router.tls.certresolver`]: opts.certResolver }
						: {}),
				},
				[middleware],
			),
		});
		return [secure, web];
	});
}

/** Beats the rule-length priority of the plain Ingress for the same host while a canary is live. */
const CANARY_ROUTE_PRIORITY = 1_000_000;

type WeightedRouting = { services: TraefikObject[]; routes: TraefikObject[] };

function hostRule(host: string, path: string): string {
	const rule = `Host(\`${host}\`)`;
	return path === "/" ? rule : `${rule} && PathPrefix(\`${path}\`)`;
}

/**
 * The legs of a weighted TraefikService. A leg with weight 0 is no portable way to say "no traffic", so at 0% the
 * canary leg and at 100% the stable leg is left out.
 */
export function weightedLegs(
	stableService: string,
	canaryService: string,
	port: number,
	canaryPercent: number,
): { name: string; kind: "Service"; port: number; weight: number }[] {
	const stable = {
		name: stableService,
		kind: "Service" as const,
		port,
		weight: 100 - canaryPercent,
	};
	const canary = { name: canaryService, kind: "Service" as const, port, weight: canaryPercent };
	if (canaryPercent <= 0) return [stable];
	if (canaryPercent >= 100) return [canary];
	return [stable, canary];
}

/**
 * Canary routing: a TraefikService splits traffic between the stable Service and the canary Service
 * by weight, and IngressRoutes (same hosts and entrypoints as the plain Ingresses) point at it.
 */
export function buildWeightedRouting(
	desired: DesiredWorkload,
	canaryPercent: number,
	opts: RoutingOptions = {},
): WeightedRouting {
	const ref = refOf(desired);
	const namespace = namespaceOf(ref);
	const labels = objectLabels(ref);
	const domains = publicDomains(desired);

	const ports = [...new Set(domains.map((d) => d.port))];
	const services: TraefikObject[] = ports.map((port) => ({
		apiVersion: "traefik.io/v1alpha1",
		kind: "TraefikService",
		metadata: { name: objectNames.weighted(ref, port), namespace, labels },
		spec: {
			weighted: {
				services: weightedLegs(
					objectNames.primary(ref),
					objectNames.canaryService(ref, desired.revisionId),
					port,
					canaryPercent,
				),
			},
		},
	}));

	const auth = authMiddlewareName(desired);
	const authList = auth ? [{ name: auth }] : [];
	const routes: TraefikObject[] = [];
	const route = (
		name: string,
		match: string,
		priority: number,
		entryPoint: string,
		backend: Record<string, unknown>,
		middlewares: { name: string }[],
		tls: { secretName?: string } | undefined,
	): TraefikObject => ({
		apiVersion: "traefik.io/v1alpha1",
		kind: "IngressRoute",
		metadata: { name, namespace, labels },
		spec: {
			entryPoints: [entryPoint],
			routes: [
				{
					match,
					kind: "Rule",
					priority,
					...(middlewares.length > 0 ? { middlewares } : {}),
					services: [backend],
				},
			],
			...(tls
				? {
						tls: tls.secretName
							? { secretName: tls.secretName }
							: opts.certResolver
								? { certResolver: opts.certResolver }
								: {},
					}
				: {}),
		},
	});

	domains.forEach((domain, index) => {
		const backend = { name: objectNames.weighted(ref, domain.port), kind: "TraefikService" };
		const match = hostRule(domain.host, domain.path);
		if (domain.https) {
			routes.push(
				route(
					objectNames.route(ref, index, true),
					match,
					CANARY_ROUTE_PRIORITY,
					"websecure",
					backend,
					authList,
					{ secretName: domainTlsSecret(desired, domain) },
				),
				route(
					objectNames.route(ref, index, false),
					match,
					CANARY_ROUTE_PRIORITY,
					"web",
					backend,
					[{ name: objectNames.redirectMiddleware(ref) }, ...authList],
					undefined,
				),
			);
		} else {
			routes.push(
				route(
					objectNames.route(ref, index, false),
					match,
					CANARY_ROUTE_PRIORITY,
					"web",
					backend,
					authList,
					undefined,
				),
			);
		}
	});

	// Redirect rules outrank the canary routes, otherwise a live canary would silently disable them.
	const rules = publicRedirects(desired);
	const port = rules.length > 0 ? redirectBackendPort(desired) : 0;
	rules.forEach((rule, index) => {
		const match = hostRule(rule.fromHost, rule.fromPath);
		const backend = { name: objectNames.primary(ref), kind: "Service", port };
		const middlewares = [{ name: objectNames.redirectRuleMiddleware(ref, index) }];
		if (rule.secure) {
			routes.push(
				route(
					objectNames.redirectRoute(ref, index, true),
					match,
					CANARY_ROUTE_PRIORITY + 1,
					"websecure",
					backend,
					middlewares,
					{ secretName: redirectTlsSecret(desired, rule) },
				),
			);
		}
		routes.push(
			route(
				objectNames.redirectRoute(ref, index, false),
				match,
				CANARY_ROUTE_PRIORITY + 1,
				"web",
				backend,
				middlewares,
				undefined,
			),
		);
	});
	return { services, routes };
}
