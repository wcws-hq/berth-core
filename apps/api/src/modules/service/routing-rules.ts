import { certificate, type DbOrTx, dnsProvider, type environment, node, service } from "@wcws/db";
import {
	DNS_PROVIDER_LABELS,
	DnsProviderKindSchema,
	effectiveBindAddress,
	effectiveRedirects,
	K8S_NODEPORT_MAX,
	K8S_NODEPORT_MIN,
	LOOPBACK_BIND_ADDRESS,
	publishConflicts,
	type ServiceSpec,
	type Violation,
} from "@wcws/shared";
import { and, eq, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import { certificateCoversHost } from "../certificate/parse";
import { specDnsProviderIds } from "../dnsProvider/service";
import { getOrgPolicy } from "../settings/service";

const err = (code: string, path: string, message: string): Violation => ({
	code,
	severity: "error",
	path,
	message,
});

type Options = { excludeServiceId?: string };

/**
 * Whether another service already answers for `host`: it serves it as a domain (any path), redirects from it, or
 * redirects to it through `wwwRedirect`. Redirects win over ordinary routes, so a redirect on a host that another
 * service serves would take that service's traffic.
 */
function otherServiceClaims(host: string, includeDomains: boolean, opts: Options): SQL {
	const claims: (SQL | undefined)[] = [
		includeDomains
			? sql`${service.spec} -> 'domains' @> ${JSON.stringify([{ host }])}::jsonb`
			: undefined,
		sql`${service.spec} -> 'redirects' @> ${JSON.stringify([{ fromHost: host }])}::jsonb`,
		host.startsWith("www.")
			? sql`(${service.spec} ->> 'wwwRedirect' = 'to-root' and ${service.spec} -> 'domains' @> ${JSON.stringify([{ host: host.slice(4) }])}::jsonb)`
			: sql`(${service.spec} ->> 'wwwRedirect' = 'to-www' and ${service.spec} -> 'domains' @> ${JSON.stringify([{ host: `www.${host}` }])}::jsonb)`,
	];
	const anyClaim = or(...claims);
	return (
		and(anyClaim, opts.excludeServiceId ? ne(service.id, opts.excludeServiceId) : undefined) ??
		sql`false`
	);
}

export async function hostIsClaimed(
	db: DbOrTx,
	host: string,
	includeDomains: boolean,
	opts: Options,
): Promise<boolean> {
	const rows = await db
		.select({ id: service.id })
		.from(service)
		.where(otherServiceClaims(host, includeDomains, opts))
		.limit(1);
	return rows.length > 0;
}

async function redirectHostViolations(
	db: DbOrTx,
	spec: ServiceSpec,
	opts: Options,
): Promise<Violation[]> {
	const out: Violation[] = [];
	const own = new Set(spec.domains.map((d) => d.host));
	const cache = new Map<string, Promise<boolean>>();
	const claimed = (host: string, includeDomains: boolean): Promise<boolean> => {
		const key = `${includeDomains}|${host}`;
		const hit = cache.get(key) ?? hostIsClaimed(db, host, includeDomains, opts);
		cache.set(key, hit);
		return hit;
	};
	// A domain of this service must not sit under another service's redirect (domains clashing with domains are DOMAIN_IN_USE).
	for (const [i, d] of spec.domains.entries()) {
		if (await claimed(d.host, false)) {
			out.push(
				err(
					"DOMAIN_REDIRECTED_BY_OTHER",
					`domains.${i}.host`,
					`${d.host} is redirected by another service.`,
				),
			);
		}
	}
	// A redirect on a host this service does not serve claims that host: no other service may use it.
	const reported = new Set<string>();
	for (const rule of effectiveRedirects(spec)) {
		if (own.has(rule.fromHost)) continue;
		const path = rule.origin === "www" ? "wwwRedirect" : `redirects.${rule.origin}.fromHost`;
		if (reported.has(path)) continue;
		if (await claimed(rule.fromHost, true)) {
			reported.add(path);
			out.push(
				err("REDIRECT_HOST_IN_USE", path, `${rule.fromHost} is already used by another service.`),
			);
		}
	}
	return out;
}

async function publishedPortViolations(
	db: DbOrTx,
	env: typeof environment.$inferSelect,
	spec: ServiceSpec,
	opts: Options,
): Promise<Violation[]> {
	const mine = spec.ports.flatMap((p, index) =>
		p.publish
			? [
					{
						index,
						protocol: p.protocol,
						hostPort: p.publish.hostPort,
						bind: effectiveBindAddress(p.publish),
					},
				]
			: [],
	);
	if (mine.length === 0) return [];
	const out: Violation[] = [];

	const target = (
		await db
			.select({ runtime: node.runtime })
			.from(node)
			.where(and(eq(node.id, spec.nodeId), eq(node.organizationId, env.organizationId)))
			.limit(1)
	)[0];
	if (target?.runtime === "kubernetes") {
		const policy = await getOrgPolicy(db, env.organizationId);
		for (const p of mine) {
			if (p.hostPort < K8S_NODEPORT_MIN || p.hostPort > K8S_NODEPORT_MAX) {
				out.push(
					err(
						"PUBLISH_NODEPORT_RANGE",
						`ports.${p.index}.publish.hostPort`,
						`On a Kubernetes node the host port is the NodePort and must be between ${K8S_NODEPORT_MIN} and ${K8S_NODEPORT_MAX}.`,
					),
				);
			}
			if (!policy.allowPublishOnAllInterfaces) {
				out.push(
					err(
						"PUBLISH_NODEPORT_ALL_INTERFACES",
						`ports.${p.index}.publish`,
						`A Kubernetes NodePort listens on every interface of the node, so it needs the policy to allow publishing beyond ${LOOPBACK_BIND_ADDRESS}.`,
					),
				);
			}
		}
	}

	const others = await db
		.select({ id: service.id, name: service.name, spec: service.spec })
		.from(service)
		.where(
			and(
				eq(service.organizationId, env.organizationId),
				eq(service.nodeId, spec.nodeId),
				opts.excludeServiceId ? ne(service.id, opts.excludeServiceId) : undefined,
				sql`jsonb_path_exists(${service.spec}, '$.ports[*].publish')`,
			),
		);
	for (const p of mine) {
		const owner = others.find((o) =>
			(o.spec.ports ?? []).some(
				(q) =>
					q.publish &&
					publishConflicts(
						{ protocol: p.protocol, hostPort: p.hostPort, bind: p.bind },
						{
							protocol: q.protocol ?? "tcp",
							hostPort: q.publish.hostPort,
							bind: effectiveBindAddress(q.publish),
						},
					),
			),
		);
		if (owner) {
			out.push(
				err(
					"PUBLISH_PORT_IN_USE",
					`ports.${p.index}.publish.hostPort`,
					`Host port ${p.hostPort}/${p.protocol} is already published by ${owner.name} on this node.`,
				),
			);
		}
	}
	return out;
}

async function certificateViolations(
	db: DbOrTx,
	env: typeof environment.$inferSelect,
	spec: ServiceSpec,
	now: Date,
): Promise<Violation[]> {
	const ids = [...new Set(spec.domains.flatMap((d) => (d.certificateId ? [d.certificateId] : [])))];
	if (ids.length === 0) return [];
	const rows = await db
		.select({
			id: certificate.id,
			name: certificate.name,
			commonName: certificate.commonName,
			subjects: certificate.subjects,
			notAfter: certificate.notAfter,
		})
		.from(certificate)
		.where(and(eq(certificate.organizationId, env.organizationId), inArray(certificate.id, ids)));
	const byId = new Map(rows.map((r) => [r.id, r]));
	const out: Violation[] = [];
	for (const [i, d] of spec.domains.entries()) {
		if (!d.certificateId) continue;
		const path = `domains.${i}.certificateId`;
		const cert = byId.get(d.certificateId);
		if (!cert) {
			out.push(err("CERTIFICATE_NOT_FOUND", path, "The certificate does not exist."));
		} else if (cert.notAfter.getTime() <= now.getTime()) {
			out.push(err("CERTIFICATE_EXPIRED", path, `Certificate ${cert.name} has expired.`));
		} else if (!certificateCoversHost(cert, d.host)) {
			out.push(
				err(
					"CERTIFICATE_HOST_MISMATCH",
					path,
					`Certificate ${cert.name} does not cover ${d.host}.`,
				),
			);
		}
	}
	return out;
}

/**
 * Domains that get their certificate through a DNS challenge: the provider must exist in the organization, the node must
 * be a Docker node (Kubernetes resolvers are cluster level), the organization needs an ACME email, and the node's edge
 * proxy holds one set of credentials per provider kind, so a second provider of a kind already in use is refused.
 */
async function dnsProviderViolations(
	db: DbOrTx,
	env: typeof environment.$inferSelect,
	spec: ServiceSpec,
	opts: Options,
): Promise<Violation[]> {
	const ids = specDnsProviderIds(spec);
	if (ids.length === 0) return [];
	const providers = await db
		.select({ id: dnsProvider.id, name: dnsProvider.name, kind: dnsProvider.kind })
		.from(dnsProvider)
		.where(and(eq(dnsProvider.organizationId, env.organizationId), inArray(dnsProvider.id, ids)));
	const byId = new Map(providers.map((p) => [p.id, p]));
	const target = (
		await db
			.select({ runtime: node.runtime })
			.from(node)
			.where(and(eq(node.id, spec.nodeId), eq(node.organizationId, env.organizationId)))
			.limit(1)
	)[0];
	const { acmeEmail } = await getOrgPolicy(db, env.organizationId);
	const out: Violation[] = [];
	const ownKinds = new Map<string, string>();
	for (const [i, d] of spec.domains.entries()) {
		if (!d.dnsProviderId) continue;
		const path = `domains.${i}.dnsProviderId`;
		const provider = byId.get(d.dnsProviderId);
		if (!provider) {
			out.push(err("DNS_PROVIDER_NOT_FOUND", path, "The DNS provider does not exist."));
			continue;
		}
		if (target?.runtime === "kubernetes") {
			out.push(
				err(
					"DNS_PROVIDER_UNSUPPORTED_RUNTIME",
					path,
					"Kubernetes nodes cannot run DNS challenges per service (their certificate resolvers are cluster level). Attach a custom certificate to the domain instead.",
				),
			);
		} else if (!acmeEmail) {
			out.push(
				err(
					"ACME_EMAIL_REQUIRED",
					path,
					"DNS challenges need an ACME account. Set the ACME email in Settings > Policy first.",
				),
			);
		}
		const other = ownKinds.get(provider.kind);
		if (other !== undefined && other !== provider.id) {
			out.push(
				err(
					"DNS_PROVIDER_KIND_CONFLICT",
					path,
					`This service uses two ${DNS_PROVIDER_LABELS[DnsProviderKindSchema.parse(provider.kind)]} providers. The edge proxy holds one set of credentials per provider kind.`,
				),
			);
		}
		ownKinds.set(provider.kind, provider.id);
	}

	// Other services on the same node, with a different provider of a kind this service needs.
	const neighbours = await db.execute<{ id: string; name: string; kind: string }>(sql`
		select distinct p.id, p.name, p.kind
		from service s,
			jsonb_array_elements(coalesce(s.spec -> 'domains', '[]'::jsonb)) as d(value),
			dns_provider p
		where s.organization_id = ${env.organizationId} and s.node_id = ${spec.nodeId}
			and p.id = d.value ->> 'dnsProviderId' and p.organization_id = ${env.organizationId}
			${opts.excludeServiceId ? sql`and s.id <> ${opts.excludeServiceId}` : sql``}
	`);
	for (const clash of neighbours) {
		const mine = [...byId.values()].find((p) => p.kind === clash.kind && p.id !== clash.id);
		if (!mine) continue;
		const index = spec.domains.findIndex((d) => d.dnsProviderId === mine.id);
		out.push(
			err(
				"DNS_PROVIDER_KIND_CONFLICT",
				`domains.${Math.max(index, 0)}.dnsProviderId`,
				`Node services already use the ${DNS_PROVIDER_LABELS[DnsProviderKindSchema.parse(clash.kind)]} provider ${clash.name}. The edge proxy holds one set of credentials per provider kind, so use that provider here too.`,
			),
		);
	}
	return out;
}

/**
 * Rules that need the database: who else answers for a host, which host ports the node already has published, the
 * Kubernetes NodePort constraints and that referenced certificates exist, are current and cover their host.
 * Shared by `evaluateSpec` and the deploy pipeline, so a deployment re-checks them against the state of that moment.
 */
export async function evaluateRoutingRules(
	db: DbOrTx,
	env: typeof environment.$inferSelect,
	spec: ServiceSpec,
	opts: Options = {},
	now: Date = new Date(),
): Promise<Violation[]> {
	return [
		...(await redirectHostViolations(db, spec, opts)),
		...(await publishedPortViolations(db, env, spec, opts)),
		...(await certificateViolations(db, env, spec, now)),
		...(await dnsProviderViolations(db, env, spec, opts)),
	];
}
