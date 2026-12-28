import { createHash } from "node:crypto";
import {
	canaryBackendName,
	dnsLabel,
	EDGE_NETWORK,
	EDGE_PROXY_CONTAINER,
	LABELS,
	routerName,
	scopeName,
} from "@wcws/runtime";
import {
	AppError,
	BASIC_AUTH_USERNAME_RE,
	BCRYPT_HASH_RE,
	canonicalize,
	type DeliveredDnsProvider,
	DNS_PROVIDER_ENV,
	type DnsProviderKind,
	type Domain,
	dnsResolverName,
	type EffectiveRedirect,
	findRedirectLoops,
	HOSTNAME_RE,
	parseRedirectTarget,
	REDIRECT_ROUTER_PRIORITY,
	SAFE_ROUTE_PATH_RE,
	WILDCARD_HOSTNAME_RE,
	WILDCARD_ROUTER_PRIORITY,
	type WorkloadRef,
} from "@wcws/shared";
import type Docker from "dockerode";
import { stringify } from "yaml";
import type { CertificateFiles } from "./certs";
import {
	COMPONENTS,
	DOCKER_LABELS,
	EDGE_ACCESS_LOG_FILE,
	EDGE_ACCESS_LOG_MOUNT,
	EDGE_ACME_VOLUME,
	EDGE_CERTS_MOUNT,
	EDGE_CERTS_VOLUME,
	EDGE_RESOLVER,
	EDGE_USER,
	LOG_MAX_FILES,
	LOG_MAX_SIZE,
	MIB,
	TRAEFIK_IMAGE,
} from "./constants";

/* ------------------------------------------------------------------ edge proxy container */

export type EdgeProxyInput = {
	bindAddress: string;
	httpPort: number;
	httpsPort: number;
	acmeEmail?: string;
	/** Absolute host directory holding the per-workload dynamic YAML files. */
	dynamicDir: string;
	/**
	 * Absolute host directory the proxy writes its JSON access log into. Absent when the directory could not be
	 * prepared; the proxy then runs without an access log.
	 */
	accessLogDir?: string;
	/**
	 * DNS-01 providers, one per kind, with their credentials. Each one adds a certificate resolver named after its
	 * kind, and its credentials become environment variables of the proxy container (never a file).
	 */
	dnsProviders?: readonly DeliveredDnsProvider[];
};

const DYNAMIC_MOUNT = "/etc/traefik/dynamic";
const ACME_MOUNT = "/acme";

/**
 * Only what the request viewer needs is kept: every other field is dropped at the source, headers are dropped,
 * and so are query parameters (a path is never logged with its query string). The agent's parser is a second
 * filter over the same whitelist.
 */
const ACCESS_LOG_FIELDS = [
	"StartUTC",
	"RouterName",
	"ServiceName",
	"RequestHost",
	"RequestMethod",
	"RequestPath",
	"DownstreamStatus",
	"DownstreamContentSize",
	"Duration",
	"ClientHost",
] as const;

function accessLogArgs(): string[] {
	return [
		"--accesslog=true",
		"--accesslog.format=json",
		`--accesslog.filepath=${EDGE_ACCESS_LOG_MOUNT}/${EDGE_ACCESS_LOG_FILE}`,
		"--accesslog.bufferingsize=100",
		"--accesslog.fields.defaultmode=drop",
		...ACCESS_LOG_FIELDS.map((name) => `--accesslog.fields.names.${name}=keep`),
		"--accesslog.fields.headers.defaultmode=drop",
		"--accesslog.fields.queryparameters.defaultmode=drop",
	];
}

/** Resolver kinds in a stable order, so the same set always renders the same container. */
export function sortedDnsKinds(
	providers: readonly Pick<DeliveredDnsProvider, "kind">[],
): DnsProviderKind[] {
	return [...new Set(providers.map((p) => p.kind))].sort();
}

function buildEdgeProxyArgs(
	input: Pick<EdgeProxyInput, "acmeEmail" | "accessLogDir" | "dnsProviders">,
): string[] {
	const args = [
		"--global.checknewversion=false",
		"--global.sendanonymoususage=false",
		"--log.level=INFO",
		...(input.accessLogDir ? accessLogArgs() : ["--accesslog=false"]),
		"--api=false",
		`--providers.file.directory=${DYNAMIC_MOUNT}`,
		"--providers.file.watch=true",
		"--providers.providersthrottleduration=300ms",
		"--entrypoints.web.address=:80",
		"--entrypoints.websecure.address=:443",
	];
	if (input.acmeEmail) {
		args.push(
			`--certificatesresolvers.${EDGE_RESOLVER}.acme.email=${input.acmeEmail}`,
			`--certificatesresolvers.${EDGE_RESOLVER}.acme.storage=${ACME_MOUNT}/acme.json`,
			`--certificatesresolvers.${EDGE_RESOLVER}.acme.httpchallenge.entrypoint=web`,
		);
		// One resolver per DNS provider kind. The challenge provider reads its credentials from the environment.
		for (const kind of sortedDnsKinds(input.dnsProviders ?? [])) {
			const name = dnsResolverName(kind);
			args.push(
				`--certificatesresolvers.${name}.acme.email=${input.acmeEmail}`,
				`--certificatesresolvers.${name}.acme.storage=${ACME_MOUNT}/${name}.json`,
				`--certificatesresolvers.${name}.acme.dnschallenge.provider=${kind}`,
			);
		}
	}
	return args;
}

/**
 * The proxy's environment for its DNS providers, sorted by name. Only the variables each kind is allowed are
 * accepted, so a delivered provider cannot set anything else on the proxy.
 */
export function dnsProviderEnvironment(providers: readonly DeliveredDnsProvider[]): string[] {
	const out: string[] = [];
	for (const provider of providers) {
		const spec = DNS_PROVIDER_ENV[provider.kind];
		const allowed = new Set([...spec.required, ...spec.optional]);
		for (const [name, value] of Object.entries(provider.env)) {
			if (!allowed.has(name)) {
				throw new AppError(
					"BAD_REQUEST",
					`${name} is not an environment variable of the ${provider.kind} DNS provider.`,
				);
			}
			out.push(`${name}=${value}`);
		}
		for (const name of spec.required) {
			if (provider.env[name] === undefined) {
				throw new AppError("BAD_REQUEST", `The ${provider.kind} DNS provider needs ${name}.`);
			}
		}
	}
	return out.sort();
}

/**
 * Hardened proxy container. Config only comes from the read-only dynamic directory; there is no
 * docker socket, no dashboard and no API. The `config-hash` label lets `prepare` detect drift.
 */
export function buildEdgeProxyOptions(input: EdgeProxyInput): {
	options: Docker.ContainerCreateOptions;
	hash: string;
} {
	const dnsProviders = input.acmeEmail ? (input.dnsProviders ?? []) : [];
	const env = dnsProviderEnvironment(dnsProviders);
	const body: Docker.ContainerCreateOptions = {
		Image: TRAEFIK_IMAGE,
		User: EDGE_USER,
		Cmd: buildEdgeProxyArgs(input),
		// Credentials of the DNS providers. Visible to root on the node through the container environment, nowhere else.
		...(env.length > 0 ? { Env: env } : {}),
		ExposedPorts: { "80/tcp": {}, "443/tcp": {} },
		HostConfig: {
			NetworkMode: EDGE_NETWORK,
			Privileged: false,
			PortBindings: {
				"80/tcp": [{ HostIp: input.bindAddress, HostPort: String(input.httpPort) }],
				"443/tcp": [{ HostIp: input.bindAddress, HostPort: String(input.httpsPort) }],
			},
			CapDrop: ["ALL"],
			CapAdd: ["NET_BIND_SERVICE"],
			SecurityOpt: ["no-new-privileges:true"],
			ReadonlyRootfs: true,
			Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=32m" },
			Memory: 512 * MIB,
			MemorySwap: 512 * MIB,
			PidsLimit: 512,
			RestartPolicy: { Name: "unless-stopped" },
			LogConfig: {
				Type: "json-file",
				Config: { "max-size": LOG_MAX_SIZE, "max-file": LOG_MAX_FILES },
			},
			Mounts: [
				{ Type: "bind", Source: input.dynamicDir, Target: DYNAMIC_MOUNT, ReadOnly: true },
				// Delivered certificates and keys; written by the agent, never writable by the proxy.
				{ Type: "volume", Source: EDGE_CERTS_VOLUME, Target: EDGE_CERTS_MOUNT, ReadOnly: true },
				...(input.acmeEmail
					? [
							{
								Type: "volume" as const,
								Source: EDGE_ACME_VOLUME,
								Target: ACME_MOUNT,
								ReadOnly: false,
							},
						]
					: []),
				// The proxy's access log: a directory it may write and only the agent reads.
				...(input.accessLogDir
					? [
							{
								Type: "bind" as const,
								Source: input.accessLogDir,
								Target: EDGE_ACCESS_LOG_MOUNT,
								ReadOnly: false,
							},
						]
					: []),
			],
		},
	};
	const hash = createHash("sha256").update(canonicalize(body)).digest("hex").slice(0, 16);
	return {
		hash,
		options: {
			...body,
			name: EDGE_PROXY_CONTAINER,
			Labels: {
				[LABELS.managed]: "true",
				[DOCKER_LABELS.component]: COMPONENTS.edgeProxy,
				[DOCKER_LABELS.configHash]: hash,
				[DOCKER_LABELS.acme]: input.acmeEmail ? "true" : "false",
				[DOCKER_LABELS.dnsResolvers]: sortedDnsKinds(dnsProviders).join(","),
				[DOCKER_LABELS.httpsPort]: String(input.httpsPort),
			},
		},
	};
}

/* ------------------------------------------------------------------ dynamic (per workload) config */

export type RoutingTargets =
	| { kind: "single"; servers: string[] }
	| {
			/** The workload sleeps: every domain is answered by the node's waker, which wakes the workload on a request. */
			kind: "waker";
			/** `http://<host>:<port>` of the waker as the proxy container reaches it. */
			url: string;
	  }
	| {
			kind: "canary";
			stable: string[];
			canary: string[];
			/** Share of traffic for the canary, 0 to 99. */
			canaryPercent: number;
			stableRevisionId: string;
			canaryRevisionId: string;
	  };

/**
 * Routing data beyond the plain domains. It is stored in the container routing label, so it holds bcrypt
 * hashes and certificate file paths but never a password or private key.
 */
export type RoutingExtras = {
	/** Concrete rules from `effectiveRedirects`. */
	redirects?: EffectiveRedirect[];
	/** Users with bcrypt hashes. */
	basicAuth?: { users: { username: string; hash: string }[] };
	/** Certificate id to the files inside the proxy container. */
	certificates?: Record<string, CertificateFiles>;
	/** DNS provider id to its kind, for the domains that get their certificate through a DNS challenge. No credentials. */
	dnsResolvers?: Record<string, DnsProviderKind>;
};

export type RoutingInput = {
	ref: WorkloadRef;
	domains: Domain[];
	targets: RoutingTargets;
	/** Public https port; the redirect middleware only needs it when it is not 443. */
	httpsPort: number;
	acme: boolean;
	/**
	 * DNS resolver kinds the proxy was started with. When given, a domain whose provider kind is not in the list is
	 * refused; leave it out to only validate the input.
	 */
	dnsKinds?: readonly DnsProviderKind[];
	/**
	 * Name of the proxy's HTTP-01 certificate resolver. Leave it out for the default (`letsencrypt`); an external proxy
	 * (single-server installs) names its own resolver in a label.
	 */
	resolver?: string;
} & RoutingExtras;

type TraefikRouter = {
	rule: string;
	entryPoints: string[];
	service: string;
	middlewares: string[];
	tls?: { certResolver?: string; domains?: { main: string; sans?: string[] }[] };
	priority?: number;
};
type TraefikService =
	| { loadBalancer: { servers: { url: string }[] } }
	| { weighted: { services: { name: string; weight: number }[] } };

export type TraefikDynamicConfig = {
	http: {
		routers: Record<string, TraefikRouter>;
		services: Record<string, TraefikService>;
		middlewares: Record<string, unknown>;
	};
	tls?: { certificates: CertificateFiles[] };
};

const NOOP_SERVICE = "noop@internal";

const RESOLVER_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

/** A resolver name goes into the proxy configuration, so it is a short lowercase word of letters, digits and dashes. */
export function validateResolverName(name: string): string {
	if (!RESOLVER_NAME_RE.test(name)) {
		throw new AppError(
			"BAD_REQUEST",
			`The certificate resolver name ${JSON.stringify(name)} is not valid.`,
		);
	}
	return name;
}

const WAKER_URL_RE = /^http:\/\/[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$/;

/** The waker's address goes into the proxy configuration, so it is a bare http origin of letters, digits, dots and dashes. */
function validateWakerUrl(url: string): string {
	if (!WAKER_URL_RE.test(url)) {
		throw new AppError("BAD_REQUEST", `The waker address ${JSON.stringify(url)} is not valid.`);
	}
	return url;
}
const CERT_FILE_RE = new RegExp(
	`^${EDGE_CERTS_MOUNT.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/[a-z0-9-]+/[0-9a-f]{16}\\.(crt|key)$`,
);

function isLocalhostHost(host: string): boolean {
	return host === "localhost" || host.endsWith(".localhost");
}

function validateDomain(d: Domain): void {
	if (!HOSTNAME_RE.test(d.host) && !WILDCARD_HOSTNAME_RE.test(d.host)) {
		throw new AppError(
			"BAD_REQUEST",
			`Domain host ${JSON.stringify(d.host)} is not a valid host name.`,
		);
	}
	if (d.host.startsWith("*.") && d.wildcard !== true) {
		throw new AppError(
			"BAD_REQUEST",
			`Domain ${d.host} is a wildcard host but is not marked as one.`,
		);
	}
	if (!SAFE_ROUTE_PATH_RE.test(d.path)) {
		throw new AppError(
			"BAD_REQUEST",
			`Domain path ${JSON.stringify(d.path)} contains characters that are not allowed in a route.`,
		);
	}
}

/**
 * The host part of a router rule. A wildcard host matches exactly one label in front of its base, spelled as an
 * anchored regular expression of escaped literals (Traefik has no glob host matcher).
 */
function hostRule(host: string): string {
	if (!host.startsWith("*.")) return `Host(\`${host}\`)`;
	return `HostRegexp(\`^[a-z0-9-]+\\.${escapeRegexLiteral(host.slice(2))}$\`)`;
}

function weightedLegs(stable: string, canary: string, percent: number): TraefikService {
	return {
		weighted: {
			services:
				percent === 0
					? [{ name: stable, weight: 100 }]
					: [
							{ name: stable, weight: 100 - percent },
							{ name: canary, weight: percent },
						],
		},
	};
}

/** Escapes every regex metacharacter so a literal path can only ever match itself. */
function escapeRegexLiteral(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function doubleDollars(value: string): string {
	return value.split("$").join("$$");
}

/**
 * Regex and replacement for a rule, built only from escaped literals of validated fields. The rule is re-checked
 * here so a value the structured schema should have excluded still cannot reach the proxy configuration.
 */
function redirectRegex(rule: EffectiveRedirect): { regex: string; replacement: string } {
	const label = rule.origin === "www" ? "the www redirect" : `redirect ${rule.origin + 1}`;
	if (!HOSTNAME_RE.test(rule.fromHost)) {
		throw new AppError("BAD_REQUEST", `The host of ${label} is not a valid hostname.`);
	}
	if (!SAFE_ROUTE_PATH_RE.test(rule.fromPath)) {
		throw new AppError(
			"BAD_REQUEST",
			`The path of ${label} contains characters that are not allowed.`,
		);
	}
	const target = parseRedirectTarget(rule.toUrl);
	if (typeof target === "string" || rule.toUrl.includes("$")) {
		throw new AppError("BAD_REQUEST", `The target of ${label} is not a valid redirect URL.`);
	}
	if (rule.preservePath && target.query !== null) {
		throw new AppError(
			"BAD_REQUEST",
			`The target of ${label} has a query string, which cannot be combined with keeping the request path.`,
		);
	}
	const prefix = rule.fromPath === "/" ? "" : rule.fromPath.replace(/\/$/, "");
	const regex = `^https?://[^/]+${escapeRegexLiteral(prefix)}(.*)$`;
	const replacement = rule.preservePath
		? `${doubleDollars(rule.toUrl.replace(/\/$/, ""))}\${1}`
		: doubleDollars(rule.toUrl);
	return { regex, replacement };
}

function validateBasicAuth(auth: NonNullable<RoutingExtras["basicAuth"]>): string[] {
	if (auth.users.length === 0)
		throw new AppError("BAD_REQUEST", "Basic auth needs at least one user.");
	return auth.users.map((u) => {
		if (!BASIC_AUTH_USERNAME_RE.test(u.username) || !BCRYPT_HASH_RE.test(u.hash)) {
			throw new AppError(
				"BAD_REQUEST",
				"Basic auth users need a plain username and a bcrypt hash.",
			);
		}
		return `${u.username}:${u.hash}`;
	});
}

function validateCertificateFiles(id: string, files: CertificateFiles): void {
	if (!CERT_FILE_RE.test(files.certFile) || !CERT_FILE_RE.test(files.keyFile)) {
		throw new AppError(
			"BAD_REQUEST",
			`The files of certificate ${id} are outside the certificate directory.`,
		);
	}
}

/**
 * Routers per domain (Host + PathPrefix), secure headers on every response, an http to https
 * redirect when https is requested for a public host, and services that point at container
 * names on the edge network. Canary uses Traefik weighted services. Redirect rules get their own
 * high-priority routers that answer without a backend; basic auth guards every router that serves content.
 */
export function buildTraefikDynamicConfig(input: RoutingInput): TraefikDynamicConfig {
	const { ref, domains, targets } = input;
	const resolver = validateResolverName(input.resolver ?? EDGE_RESOLVER);
	const base = dnsLabel(`${scopeName(ref)}-${ref.name}`, 128);
	const headersName = `${base}-headers`;
	const redirectName = `${base}-https`;
	const authName = `${base}-auth`;
	const routers: Record<string, TraefikRouter> = {};
	const services: Record<string, TraefikService> = {};
	let needsRedirect = false;

	if (targets.kind === "canary" && (targets.canaryPercent < 0 || targets.canaryPercent > 99)) {
		throw new AppError("BAD_REQUEST", "canaryPercent must be between 0 and 99.");
	}
	const redirects = input.redirects ?? [];
	if (findRedirectLoops(redirects).length > 0) {
		throw new AppError("BAD_REQUEST", "The redirect rules form a loop.");
	}
	const authUsers = input.basicAuth ? validateBasicAuth(input.basicAuth) : undefined;
	const authed = authUsers ? [authName] : [];
	const certificates = input.certificates ?? {};
	for (const [id, files] of Object.entries(certificates)) validateCertificateFiles(id, files);

	const urls = (names: string[], port: number) =>
		names.map((n) => ({ url: `http://${n}:${port}` }));
	for (const d of domains) {
		validateDomain(d);
		const svc = `${base}-${d.port}`;
		if (services[svc]) continue;
		if (targets.kind === "waker") {
			services[svc] = { loadBalancer: { servers: [{ url: validateWakerUrl(targets.url) }] } };
		} else if (targets.kind === "single") {
			services[svc] = { loadBalancer: { servers: urls(targets.servers, d.port) } };
		} else {
			// The legs carry their revision: the proxy logs the leg that answered, and that is how the control
			// plane tells canary requests from stable ones. At 0% the canary leg is not defined at all.
			const stableLeg = canaryBackendName(svc, "stable", targets.stableRevisionId);
			const canaryLeg = canaryBackendName(svc, "canary", targets.canaryRevisionId);
			services[stableLeg] = { loadBalancer: { servers: urls(targets.stable, d.port) } };
			if (targets.canaryPercent > 0) {
				services[canaryLeg] = { loadBalancer: { servers: urls(targets.canary, d.port) } };
			}
			services[svc] = weightedLegs(stableLeg, canaryLeg, targets.canaryPercent);
		}
	}

	const certOf = (d: Domain): CertificateFiles | undefined => {
		if (d.certificateId === undefined) return undefined;
		const files = certificates[d.certificateId];
		if (!files)
			throw new AppError("BAD_REQUEST", `Certificate ${d.certificateId} was not delivered.`);
		return files;
	};
	const certForHost = (host: string): CertificateFiles | undefined => {
		const d = domains.find((x) => x.host === host && x.certificateId !== undefined);
		return d ? certOf(d) : undefined;
	};
	const dnsDomainForHost = (host: string): Domain | undefined =>
		domains.find((x) => x.host === host && x.dnsProviderId !== undefined);
	const usedCertificates = new Map<string, CertificateFiles>();
	const dnsResolverOf = (d: Domain): string => {
		const providerId = d.dnsProviderId;
		const kind = providerId === undefined ? undefined : input.dnsResolvers?.[providerId];
		if (kind === undefined) {
			throw new AppError("BAD_REQUEST", `The DNS provider of ${d.host} was not delivered.`);
		}
		if (input.dnsKinds !== undefined && !input.dnsKinds.includes(kind)) {
			throw new AppError(
				"BAD_REQUEST",
				`The edge proxy has no ${kind} DNS resolver for ${d.host}. Prepare the node again so it receives the provider.`,
			);
		}
		return dnsResolverName(kind);
	};
	const tlsFor = (
		host: string,
		files: CertificateFiles | undefined,
		dnsDomain?: Domain,
	): NonNullable<TraefikRouter["tls"]> => {
		if (files) {
			usedCertificates.set(files.certFile, files);
			return {};
		}
		if (dnsDomain) {
			// A wildcard certificate is requested for the wildcard name itself; a plain host follows its router rule.
			return {
				certResolver: dnsResolverOf(dnsDomain),
				...(dnsDomain.wildcard === true ? { domains: [{ main: dnsDomain.host }] } : {}),
			};
		}
		return input.acme && !isLocalhostHost(host) ? { certResolver: resolver } : {};
	};

	domains.forEach((d, i) => {
		const name = routerName(ref, i);
		const service = `${base}-${d.port}`;
		const rule = `${hostRule(d.host)} && PathPrefix(\`${d.path}\`)`;
		const redirect = d.https && !isLocalhostHost(d.host);
		// A wildcard never outranks a host that has a domain of its own.
		const priority = d.wildcard === true ? { priority: WILDCARD_ROUTER_PRIORITY } : {};
		if (redirect) needsRedirect = true;
		routers[name] = {
			rule,
			entryPoints: ["web"],
			service,
			// A router that only redirects serves no content, so it is not guarded.
			middlewares: redirect ? [redirectName] : [headersName, ...authed],
			...priority,
		};
		if (d.https) {
			routers[`${name}-tls`] = {
				rule,
				entryPoints: ["websecure"],
				service,
				middlewares: [headersName, ...authed],
				tls: tlsFor(d.host, certOf(d), d.dnsProviderId === undefined ? undefined : d),
				...priority,
			};
		}
	});

	const middlewares: Record<string, unknown> = {
		[headersName]: {
			headers: {
				stsSeconds: 31_536_000,
				stsIncludeSubdomains: true,
				contentTypeNosniff: true,
				frameDeny: true,
				referrerPolicy: "strict-origin-when-cross-origin",
			},
		},
	};
	if (needsRedirect) {
		middlewares[redirectName] = {
			redirectScheme: {
				scheme: "https",
				permanent: true,
				...(input.httpsPort === 443 ? {} : { port: String(input.httpsPort) }),
			},
		};
	}
	// The proxy checks the credentials first, so an unauthenticated request is answered 401 here and never wakes anything.
	// A route that points at the waker keeps the header: the waker replays the request to this proxy after the wake, and
	// the proxy checks it again then. Stripping it would turn every request after a wake into a 401.
	if (authUsers) {
		middlewares[authName] = {
			basicAuth: { users: authUsers, removeHeader: targets.kind !== "waker" },
		};
	}

	redirects.forEach((rule, i) => {
		const { regex, replacement } = redirectRegex(rule);
		const name = `${base}-redir-${i}`;
		middlewares[name] = {
			redirectRegex: { regex, replacement, permanent: rule.permanent },
		};
		const match =
			rule.fromPath === "/"
				? `Host(\`${rule.fromHost}\`)`
				: `Host(\`${rule.fromHost}\`) && PathPrefix(\`${rule.fromPath}\`)`;
		routers[name] = {
			rule: match,
			entryPoints: ["web"],
			service: NOOP_SERVICE,
			middlewares: [name],
			priority: REDIRECT_ROUTER_PRIORITY,
		};
		if (rule.secure) {
			routers[`${name}-tls`] = {
				rule: match,
				entryPoints: ["websecure"],
				service: NOOP_SERVICE,
				middlewares: [name],
				tls: tlsFor(rule.fromHost, certForHost(rule.fromHost), dnsDomainForHost(rule.fromHost)),
				priority: REDIRECT_ROUTER_PRIORITY,
			};
		}
	});

	const config: TraefikDynamicConfig = { http: { routers, services, middlewares } };
	if (usedCertificates.size > 0) config.tls = { certificates: [...usedCertificates.values()] };
	return config;
}

export function renderTraefikYaml(config: TraefikDynamicConfig): string {
	return `# Managed by Berth. Changes are overwritten on the next deployment.\n${stringify(config, { lineWidth: 0 })}`;
}
