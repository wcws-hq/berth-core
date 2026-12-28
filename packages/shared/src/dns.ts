import { z } from "zod";

/**
 * DNS providers that can answer an ACME DNS-01 challenge, which is what a wildcard certificate needs. Each one is a
 * provider of the ACME client inside the edge proxy (Traefik uses lego), and the credentials reach it only through
 * the proxy container's environment, with the variable names below. Nothing else is accepted, so a delivered
 * "provider" cannot be used to set arbitrary environment variables on the proxy.
 */
export const DNS_PROVIDER_KINDS = ["cloudflare", "route53", "digitalocean", "hetzner"] as const;
export const DnsProviderKindSchema = z.enum(DNS_PROVIDER_KINDS);
export type DnsProviderKind = z.infer<typeof DnsProviderKindSchema>;

export const DNS_PROVIDER_LABELS: Readonly<Record<DnsProviderKind, string>> = {
	cloudflare: "Cloudflare",
	route53: "Amazon Route 53",
	digitalocean: "DigitalOcean",
	hetzner: "Hetzner DNS",
};

/**
 * The only hosts a provider's credentials are ever sent to. The test call is built from these and refuses anything
 * else, so a credential cannot be pointed at another server.
 */
export const DNS_PROVIDER_API_HOSTS: Readonly<Record<DnsProviderKind, readonly string[]>> = {
	cloudflare: ["api.cloudflare.com"],
	route53: ["route53.amazonaws.com"],
	digitalocean: ["api.digitalocean.com"],
	hetzner: ["api.hetzner.cloud"],
};

/** Environment variables of each provider inside the proxy container: the allowlist and which ones are required. */
export const DNS_PROVIDER_ENV: Readonly<
	Record<DnsProviderKind, { required: readonly string[]; optional: readonly string[] }>
> = {
	cloudflare: { required: ["CF_DNS_API_TOKEN"], optional: [] },
	route53: {
		required: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
		optional: ["AWS_REGION"],
	},
	digitalocean: { required: ["DO_AUTH_TOKEN"], optional: [] },
	hetzner: { required: ["HETZNER_API_KEY"], optional: [] },
};

/** Name of the certificate resolver the edge proxy gets for one provider kind. */
export const dnsResolverName = (kind: DnsProviderKind): string => `dns-${kind}`;

const TOKEN_RE = /^[\x21-\x7e]+$/;
const token = (what: string) =>
	z
		.string()
		.trim()
		.min(8, `${what} is too short`)
		.max(512)
		.regex(TOKEN_RE, `${what} must be printable characters without spaces`);

export const DnsCredentialsSchemas = {
	cloudflare: z.object({ apiToken: token("The API token") }).strict(),
	route53: z
		.object({
			accessKeyId: z
				.string()
				.trim()
				.regex(/^[A-Z0-9]{16,128}$/, "must look like an AWS access key id"),
			secretAccessKey: token("The secret access key").pipe(z.string().min(20).max(128)),
			region: z
				.string()
				.trim()
				.regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "must be an AWS region such as us-east-1")
				.default("us-east-1"),
		})
		.strict(),
	digitalocean: z.object({ apiToken: token("The API token") }).strict(),
	hetzner: z.object({ apiToken: token("The API token") }).strict(),
} as const satisfies Record<DnsProviderKind, z.ZodType>;

export type DnsCredentials = {
	[K in DnsProviderKind]: z.infer<(typeof DnsCredentialsSchemas)[K]>;
};

/** A provider kind together with credentials of that kind's shape. */
export type DnsProviderAuth = {
	[K in DnsProviderKind]: { kind: K; credentials: DnsCredentials[K] };
}[DnsProviderKind];

export const DNS_PROVIDER_NAME_MAX = 64;
export const DnsProviderNameSchema = z.string().trim().min(1).max(DNS_PROVIDER_NAME_MAX);

/** Create input: the credentials are validated against the kind they are given for. */
export const DnsProviderCreateSchema = z.discriminatedUnion("kind", [
	z.object({
		name: DnsProviderNameSchema,
		kind: z.literal("cloudflare"),
		credentials: DnsCredentialsSchemas.cloudflare,
	}),
	z.object({
		name: DnsProviderNameSchema,
		kind: z.literal("route53"),
		credentials: DnsCredentialsSchemas.route53,
	}),
	z.object({
		name: DnsProviderNameSchema,
		kind: z.literal("digitalocean"),
		credentials: DnsCredentialsSchemas.digitalocean,
	}),
	z.object({
		name: DnsProviderNameSchema,
		kind: z.literal("hetzner"),
		credentials: DnsCredentialsSchemas.hetzner,
	}),
]);

/** Credentials of unknown shape checked against `kind`, as a typed provider. Throws a ZodError when they do not fit. */
export function parseDnsAuth(kind: DnsProviderKind, credentials: unknown): DnsProviderAuth {
	switch (kind) {
		case "cloudflare":
			return { kind, credentials: DnsCredentialsSchemas.cloudflare.parse(credentials) };
		case "route53":
			return { kind, credentials: DnsCredentialsSchemas.route53.parse(credentials) };
		case "digitalocean":
			return { kind, credentials: DnsCredentialsSchemas.digitalocean.parse(credentials) };
		case "hetzner":
			return { kind, credentials: DnsCredentialsSchemas.hetzner.parse(credentials) };
	}
}

/** The environment the proxy container gets for one provider. */
export function dnsProviderEnv(auth: DnsProviderAuth): Record<string, string> {
	switch (auth.kind) {
		case "cloudflare":
			return { CF_DNS_API_TOKEN: auth.credentials.apiToken };
		case "route53":
			return {
				AWS_ACCESS_KEY_ID: auth.credentials.accessKeyId,
				AWS_SECRET_ACCESS_KEY: auth.credentials.secretAccessKey,
				AWS_REGION: auth.credentials.region,
			};
		case "digitalocean":
			return { DO_AUTH_TOKEN: auth.credentials.apiToken };
		case "hetzner":
			return { HETZNER_API_KEY: auth.credentials.apiToken };
	}
}

/**
 * A provider with its credentials as the edge proxy needs them. Sent only inside the signed `node.prepare` command
 * and kept in the proxy container's environment, so it is readable by root on the node and by nobody else.
 */
export const DeliveredDnsProviderSchema = z
	.object({
		kind: DnsProviderKindSchema,
		env: z.record(z.string(), z.string().min(1).max(512).regex(TOKEN_RE)),
	})
	.superRefine((value, ctx) => {
		const spec = DNS_PROVIDER_ENV[value.kind];
		const allowed = new Set([...spec.required, ...spec.optional]);
		for (const key of Object.keys(value.env)) {
			if (!allowed.has(key)) {
				ctx.addIssue({
					code: "custom",
					path: ["env", key],
					message: `${key} is not a variable of the ${value.kind} provider`,
				});
			}
		}
		for (const key of spec.required) {
			if (value.env[key] === undefined) {
				ctx.addIssue({ code: "custom", path: ["env", key], message: `${key} is required` });
			}
		}
	});
export type DeliveredDnsProvider = z.infer<typeof DeliveredDnsProviderSchema>;

/** The most providers one node can carry: one per kind, because the proxy reads one set of variables per kind. */
export const MAX_DNS_PROVIDERS = DNS_PROVIDER_KINDS.length;

/** Which DNS provider (and so which resolver) a workload's domains use, without any credential. */
export const DnsResolverRefSchema = z.object({
	providerId: z.string().min(1).max(64),
	kind: DnsProviderKindSchema,
});
export type DnsResolverRef = z.infer<typeof DnsResolverRefSchema>;
