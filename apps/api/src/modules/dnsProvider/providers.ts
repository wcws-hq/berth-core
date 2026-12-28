import {
	AppError,
	DNS_PROVIDER_API_HOSTS,
	DNS_PROVIDER_LABELS,
	type DnsProviderAuth,
	type DnsProviderKind,
} from "@wcws/shared";
import { z } from "zod";
import { type OutboundFetch, outboundFetch } from "../../safe-fetch";
import { signRequestV4 } from "./sigv4";

export type DnsTestResult = { ok: boolean; message: string };

type ProviderRequest = { url: URL; headers: Record<string, string> };

const ZONE_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_ZONES_SHOWN = 5;
const TEST_TIMEOUT_MS = 10_000;
const TEST_MAX_BYTES = 512 * 1024;

/**
 * The credential never goes anywhere but the provider's own API. This is the one check every outgoing request passes:
 * the URL must be https and its host one of the hosts `DNS_PROVIDER_API_HOSTS` lists for the kind.
 */
export function assertProviderHost(kind: DnsProviderKind, url: URL): void {
	if (url.protocol !== "https:" || !DNS_PROVIDER_API_HOSTS[kind].includes(url.hostname)) {
		throw new AppError(
			"INTERNAL",
			`Refusing to send ${DNS_PROVIDER_LABELS[kind]} credentials to ${url.hostname}.`,
		);
	}
}

/** A cheap, read-only call that proves the credential works and shows which zones it can see. */
function testRequest(auth: DnsProviderAuth, now: Date): ProviderRequest {
	switch (auth.kind) {
		case "cloudflare":
			return {
				url: new URL("https://api.cloudflare.com/client/v4/zones?per_page=50"),
				headers: { authorization: `Bearer ${auth.credentials.apiToken}` },
			};
		case "digitalocean":
			return {
				url: new URL("https://api.digitalocean.com/v2/domains?per_page=50"),
				headers: { authorization: `Bearer ${auth.credentials.apiToken}` },
			};
		case "hetzner":
			return {
				url: new URL("https://api.hetzner.cloud/v1/zones?per_page=50"),
				headers: { authorization: `Bearer ${auth.credentials.apiToken}` },
			};
		case "route53": {
			const url = new URL("https://route53.amazonaws.com/2013-04-01/hostedzone?maxitems=50");
			return {
				url,
				headers: {
					...signRequestV4({
						method: "GET",
						url,
						accessKeyId: auth.credentials.accessKeyId,
						secretAccessKey: auth.credentials.secretAccessKey,
						// Route 53 is a global service signed for us-east-1 whatever region the challenge client is given.
						region: "us-east-1",
						service: "route53",
						now,
					}),
					accept: "application/xml",
				},
			};
		}
	}
}

const Named = z.array(z.object({ name: z.string() }));
const ZoneBodies = {
	cloudflare: z.object({ success: z.literal(true), result: Named }).transform((b) => b.result),
	digitalocean: z.object({ domains: Named }).transform((b) => b.domains),
	hetzner: z.object({ zones: Named }).transform((b) => b.zones),
};

function validName(name: string): string[] {
	const lower = name.replace(/\.$/, "").toLowerCase();
	return ZONE_NAME_RE.test(lower) ? [lower] : [];
}

/** Zone names out of a successful response, or null when the answer is not what the provider's API returns. */
function zonesOf(kind: DnsProviderKind, body: string): string[] | null {
	if (kind === "route53") {
		if (!body.includes("<ListHostedZonesResponse")) return null;
		return [...body.matchAll(/<HostedZone>[\s\S]*?<Name>([^<]+)<\/Name>/g)].flatMap((m) =>
			validName(m[1] ?? ""),
		);
	}
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		return null;
	}
	const parsed = ZoneBodies[kind].safeParse(json);
	return parsed.success ? parsed.data.flatMap((zone) => validName(zone.name)) : null;
}

function zoneSummary(zones: string[]): string {
	if (zones.length === 0) {
		return "The credentials work, but they cannot see any DNS zone. A challenge needs permission to edit the zone's records.";
	}
	const shown = zones.slice(0, MAX_ZONES_SHOWN).join(", ");
	const more = zones.length > MAX_ZONES_SHOWN ? ` and ${zones.length - MAX_ZONES_SHOWN} more` : "";
	return `The credentials work. Zones they can see: ${shown}${more}.`;
}

/**
 * Validate credentials against the provider's API through the SSRF-guarded outbound client. Never throws for a
 * provider or network failure: those come back as `ok: false` with a message that carries no credential.
 */
export async function testDnsProvider(
	auth: DnsProviderAuth,
	options: { fetcher?: OutboundFetch; now?: Date } = {},
): Promise<DnsTestResult> {
	const label = DNS_PROVIDER_LABELS[auth.kind];
	const request = testRequest(auth, options.now ?? new Date());
	assertProviderHost(auth.kind, request.url);
	try {
		const res = await (options.fetcher ?? outboundFetch)({
			url: request.url,
			method: "GET",
			headers: request.headers,
			timeoutMs: TEST_TIMEOUT_MS,
			maxBytes: TEST_MAX_BYTES,
		});
		if (res.status === 401 || res.status === 403) {
			return { ok: false, message: `${label} rejected the credentials (HTTP ${res.status}).` };
		}
		if (res.status < 200 || res.status >= 300) {
			return { ok: false, message: `${label} answered with HTTP ${res.status}.` };
		}
		const zones = zonesOf(auth.kind, res.body);
		if (zones === null) {
			return {
				ok: false,
				message: `${label} answered with something that is not its API response.`,
			};
		}
		return { ok: zones.length > 0, message: zoneSummary(zones) };
	} catch (err) {
		if (err instanceof AppError) return { ok: false, message: err.message };
		throw err;
	}
}
