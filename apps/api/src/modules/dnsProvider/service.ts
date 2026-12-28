import type { Keyring } from "@wcws/crypto";
import { type DbOrTx, dnsProvider, type Envelope, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type DeliveredDnsProvider,
	DNS_PROVIDER_LABELS,
	type DnsProviderAuth,
	type DnsProviderKind,
	DnsProviderKindSchema,
	type DnsResolverRef,
	dnsProviderEnv,
	parseDnsAuth,
	type ServiceSpec,
} from "@wcws/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { iso } from "../../util";

const log = getLogger("dns-provider");

type DnsProviderRow = typeof dnsProvider.$inferSelect;

export const credentialsAad = (id: string): string => `dns_provider.credentials:${id}`;

export type UsedBy = { id: string; name: string };

/**
 * Metadata only. There is deliberately no field that could carry a credential, and nothing a credential could be
 * derived from (no hint, no length): the only way to a credential is the signed `node.prepare` command.
 */
export function toDto(row: Omit<DnsProviderRow, "credentials">, usedBy: UsedBy[]) {
	return {
		id: row.id,
		name: row.name,
		kind: DnsProviderKindSchema.parse(row.kind),
		usedBy,
		lastTest:
			row.lastTestAt === null
				? null
				: {
						at: iso(row.lastTestAt),
						ok: row.lastTestOk === true,
						message: row.lastTestMessage ?? "",
					},
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

/** Credentials sent for an existing provider, checked against its kind. A wrong shape is the caller's mistake, not ours. */
export function credentialsForKind(kind: DnsProviderKind, credentials: unknown): DnsProviderAuth {
	try {
		return parseDnsAuth(kind, credentials);
	} catch (err) {
		if (!(err instanceof z.ZodError)) throw err;
		throw new AppError(
			"BAD_REQUEST",
			`The credentials do not fit a ${DNS_PROVIDER_LABELS[kind]} provider: ${err.issues.map((i) => `${i.path.join(".") || "credentials"} ${i.message}`).join("; ")}`,
		);
	}
}

export function sealCredentials(keyring: Keyring, id: string, auth: DnsProviderAuth): Envelope {
	return toEnvelope(keyring.encrypt(JSON.stringify(auth.credentials), credentialsAad(id)));
}

/** Decrypt and re-validate a row's credentials. A failure is an error, never a fallback to something else. */
export function openCredentials(
	keyring: Keyring,
	row: Pick<DnsProviderRow, "id" | "kind" | "credentials">,
): DnsProviderAuth {
	const kind = DnsProviderKindSchema.parse(row.kind);
	try {
		const raw: unknown = JSON.parse(keyring.decrypt(row.credentials, credentialsAad(row.id)));
		return parseDnsAuth(kind, raw);
	} catch (err) {
		log.error({ err, dnsProviderId: row.id }, "DNS provider credentials could not be opened");
		throw new AppError("INTERNAL", "The DNS provider's credentials could not be decrypted.");
	}
}

/** Services of the organization that use a provider for one of their domains (all providers when `ids` is omitted). */
export async function dnsProviderUsage(
	db: DbOrTx,
	organizationId: string,
	ids?: readonly string[],
): Promise<Map<string, UsedBy[]>> {
	if (ids?.length === 0) return new Map();
	const rows = await db.execute<{ provider_id: string; id: string; name: string }>(sql`
		select d.value ->> 'dnsProviderId' as provider_id, s.id, s.name
		from service s, jsonb_array_elements(coalesce(s.spec -> 'domains', '[]'::jsonb)) as d(value)
		where s.organization_id = ${organizationId}
			and d.value ? 'dnsProviderId'
			${
				ids
					? sql`and d.value ->> 'dnsProviderId' in (${sql.join(
							ids.map((id) => sql`${id}`),
							sql`, `,
						)})`
					: sql``
			}
		group by 1, s.id, s.name
		order by s.name
	`);
	const out = new Map<string, UsedBy[]>();
	for (const r of rows) {
		out.set(r.provider_id, [...(out.get(r.provider_id) ?? []), { id: r.id, name: r.name }]);
	}
	return out;
}

/** Distinct provider ids named by the domains of a spec. */
export const specDnsProviderIds = (spec: Pick<ServiceSpec, "domains">): string[] => [
	...new Set(spec.domains.flatMap((d) => (d.dnsProviderId ? [d.dnsProviderId] : []))),
];

/** Kinds of the providers a spec names, for the `dnsResolvers` of a workload. A missing provider is an error. */
export async function loadDnsResolvers(
	db: DbOrTx,
	organizationId: string,
	spec: Pick<ServiceSpec, "domains">,
): Promise<DnsResolverRef[]> {
	const ids = specDnsProviderIds(spec);
	if (ids.length === 0) return [];
	const rows = await db
		.select({ id: dnsProvider.id, kind: dnsProvider.kind })
		.from(dnsProvider)
		.where(and(eq(dnsProvider.organizationId, organizationId), inArray(dnsProvider.id, ids)));
	const kinds = new Map(rows.map((r) => [r.id, DnsProviderKindSchema.parse(r.kind)]));
	return ids.map((providerId) => {
		const kind = kinds.get(providerId);
		if (!kind) {
			throw new AppError(
				"POLICY_VIOLATION",
				"A DNS provider used by this service does not exist anymore.",
			);
		}
		return { providerId, kind };
	});
}

export type NodeDnsProviders = {
	providers: DeliveredDnsProvider[];
	/** Provider id to the time its credentials last changed: what a node's prepared state is compared against. */
	versions: Record<string, string>;
};

/**
 * The providers an edge proxy needs: every provider used by a domain of a service placed on the node, plus
 * `extraIds` (the service being deployed). One per kind: two different providers of one kind are refused because the
 * proxy reads a single set of credentials per kind. The result carries credentials; it only ever goes into the signed
 * `node.prepare` command.
 */
export async function loadNodeDnsProviders(
	db: DbOrTx,
	keyring: Keyring,
	organizationId: string,
	nodeId: string,
	extraIds: readonly string[] = [],
): Promise<NodeDnsProviders> {
	const used = await db.execute<{ id: string }>(sql`
		select distinct d.value ->> 'dnsProviderId' as id
		from service s, jsonb_array_elements(coalesce(s.spec -> 'domains', '[]'::jsonb)) as d(value)
		where s.organization_id = ${organizationId} and s.node_id = ${nodeId} and d.value ? 'dnsProviderId'
	`);
	const ids = [...new Set([...used.map((r) => r.id), ...extraIds])];
	if (ids.length === 0) return { providers: [], versions: {} };
	const rows = await db
		.select()
		.from(dnsProvider)
		.where(and(eq(dnsProvider.organizationId, organizationId), inArray(dnsProvider.id, ids)));
	const byKind = new Map<DnsProviderKind, DnsProviderRow>();
	for (const row of rows) {
		const kind = DnsProviderKindSchema.parse(row.kind);
		const other = byKind.get(kind);
		if (other) {
			throw new AppError(
				"CONFLICT",
				`This node uses two ${DNS_PROVIDER_LABELS[kind]} DNS providers (${other.name} and ${row.name}). The edge proxy holds one set of credentials per provider kind.`,
			);
		}
		byKind.set(kind, row);
	}
	const providers: DeliveredDnsProvider[] = [];
	const versions: Record<string, string> = {};
	for (const row of byKind.values()) {
		const auth = openCredentials(keyring, row);
		providers.push({ kind: auth.kind, env: dnsProviderEnv(auth) });
		versions[row.id] = iso(row.updatedAt);
	}
	return { providers, versions };
}

/** Whether a node's prepared providers already match what it needs (every needed provider, same credential version). */
export function dnsIsCurrent(
	prepared: Record<string, string> | undefined,
	needed: Record<string, string>,
): boolean {
	return Object.entries(needed).every(([id, version]) => prepared?.[id] === version);
}
