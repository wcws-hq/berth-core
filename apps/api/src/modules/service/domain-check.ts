import { BlockList, isIP } from "node:net";
import { AppError, classifyAddress, HOSTNAME_RE, WILDCARD_HOSTNAME_RE } from "@wcws/shared";
import { DNS_QUERY_TIMEOUT_MS, type DnsLookup } from "../../dns-lookup";

type DomainCheckStatus = "ok" | "wrong-address" | "unresolved" | "proxied" | "unknown-address";

export type DomainCheck = {
	status: DomainCheckStatus;
	/** Public addresses the name resolves to. Private answers are never listed, only counted in the note. */
	records: string[];
	/** The public address of the service's server, or null when Berth does not know it. */
	expected: string | null;
	note: string;
};

/**
 * Address ranges Cloudflare serves proxied sites from. Published by Cloudflare at https://www.cloudflare.com/ips-v4
 * and https://www.cloudflare.com/ips-v6 (https://www.cloudflare.com/ips/). The list changes rarely; compare it with
 * the published one when updating.
 */
const CLOUDFLARE_RANGES = {
	v4: [
		"173.245.48.0/20",
		"103.21.244.0/22",
		"103.22.200.0/22",
		"103.31.4.0/22",
		"141.101.64.0/18",
		"108.162.192.0/18",
		"190.93.240.0/20",
		"188.114.96.0/20",
		"197.234.240.0/22",
		"198.41.128.0/17",
		"162.158.0.0/15",
		"104.16.0.0/13",
		"104.24.0.0/14",
		"172.64.0.0/13",
		"131.0.72.0/22",
	],
	v6: [
		"2400:cb00::/32",
		"2606:4700::/32",
		"2803:f800::/32",
		"2405:b500::/32",
		"2405:8100::/32",
		"2a06:98c0::/29",
		"2c0f:f248::/32",
	],
} as const;

const cloudflare = new BlockList();
for (const cidr of CLOUDFLARE_RANGES.v4) {
	const [net = "", prefix = "0"] = cidr.split("/");
	cloudflare.addSubnet(net, Number(prefix), "ipv4");
}
for (const cidr of CLOUDFLARE_RANGES.v6) {
	const [net = "", prefix = "0"] = cidr.split("/");
	cloudflare.addSubnet(net, Number(prefix), "ipv6");
}

const isCloudflareAddress = (address: string): boolean =>
	cloudflare.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/** Names that only exist inside a network. They are never looked up, so the check cannot probe an internal resolver. */
const INTERNAL_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".lan",
	".home.arpa",
	".localdomain",
	".intranet",
	".corp",
	".private",
];

/** Label tried under a wildcard domain. Any label works for a wildcard record; this one is unlikely to be set by hand. */
const WILDCARD_PROBE_LABEL = "berth-dns-check";

/** The name to resolve for a host of a domain row, or an error when the host is not one that may be looked up. */
export function resolvableName(host: string): { name: string; wildcard: boolean } {
	const lower = host.trim().toLowerCase();
	const wildcard = WILDCARD_HOSTNAME_RE.test(lower);
	if (!wildcard && !HOSTNAME_RE.test(lower)) {
		throw new AppError("BAD_REQUEST", "That is not a valid host name.");
	}
	const base = wildcard ? lower.slice(2) : lower;
	if (isIP(base) !== 0 || /^[0-9.]+$/.test(base)) {
		throw new AppError("BAD_REQUEST", "A domain is a name, not an IP address.");
	}
	if (!base.includes(".") || base === "localhost") {
		throw new AppError(
			"BAD_REQUEST",
			"Internal names cannot be checked: add a full public domain.",
		);
	}
	if (INTERNAL_SUFFIXES.some((suffix) => base.endsWith(suffix))) {
		throw new AppError(
			"BAD_REQUEST",
			"Internal names cannot be checked: add a full public domain.",
		);
	}
	return { name: wildcard ? `${WILDCARD_PROBE_LABEL}.${base}` : base, wildcard };
}

type Answer = { records: string[]; failed: boolean };

/** A resolver error that means the name has no record of that type, as opposed to the resolver failing. */
const isNoRecord = (err: unknown): boolean =>
	err instanceof Error && "code" in err && (err.code === "ENODATA" || err.code === "ENOTFOUND");

async function ask(query: () => Promise<string[]>): Promise<Answer> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => deadline.reject(new Error("timeout")),
		DNS_QUERY_TIMEOUT_MS + 1000,
	);
	try {
		return { records: await Promise.race([query(), deadline.promise]), failed: false };
	} catch (err) {
		return { records: [], failed: !isNoRecord(err) };
	} finally {
		clearTimeout(timer);
	}
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Resolve the A and AAAA records of a domain and compare them with the address of the server that runs the service.
 * The name must pass the host rules and not be internal; a private address in the answer is never reported as correct.
 */
export async function checkDomainDns(
	host: string,
	expected: string | null,
	lookup: DnsLookup,
): Promise<DomainCheck> {
	const { name, wildcard } = resolvableName(host);
	const [a, aaaa] = await Promise.all([
		ask(() => lookup.resolve4(name)),
		ask(() => lookup.resolve6(name)),
	]);
	const answered = [...a.records, ...aaaa.records];
	const where = wildcard ? `A sample name under ${host}` : host;

	if (answered.length === 0) {
		return {
			status: "unresolved",
			records: [],
			expected,
			note:
				a.failed && aaaa.failed
					? "The DNS lookup failed or timed out. Try again in a moment."
					: `${where} has no A or AAAA record yet. Add one that points to this server, then check again.`,
		};
	}

	const publicRecords = answered.filter((r) => classifyAddress(r) === "public");
	const hidden = answered.length - publicRecords.length;
	if (hidden > 0) {
		return {
			status: "wrong-address",
			records: publicRecords,
			expected,
			note: `${where} resolves to a private or reserved address. Visitors on the internet cannot reach that. Point it at this server's public address.`,
		};
	}

	if (publicRecords.every(isCloudflareAddress)) {
		return {
			status: "proxied",
			records: publicRecords,
			expected,
			note: `${where} is behind Cloudflare, so its address cannot be compared with this server. Make sure the Cloudflare record points at this server. The normal certificate check usually works through the proxy, but it can fail for reasons specific to the zone, a record that points elsewhere being the most common. If no certificate appears or Cloudflare shows error 525, check that record first, then give the domain a DNS provider (a Cloudflare API token) or upload a Cloudflare Origin Certificate. Use the SSL mode Full or Full (strict), never Flexible.`,
		};
	}

	if (expected === null) {
		return {
			status: "unknown-address",
			records: publicRecords,
			expected: null,
			note: `${where} resolves to ${publicRecords.join(", ")}. This server's public address is unknown, so Berth cannot compare it. Check that one of these is the address of the server that runs the service.`,
		};
	}

	const family = isIP(expected) === 6 ? aaaa.records : a.records;
	const otherFamily = isIP(expected) === 6 ? a.records : aaaa.records;
	if (family.length > 0 && family.every((r) => same(r, expected))) {
		return {
			status: "ok",
			records: publicRecords,
			expected,
			note:
				otherFamily.length > 0
					? `${where} points to this server (${expected}). It also has ${isIP(expected) === 6 ? "A" : "AAAA"} records, which this check cannot compare.`
					: `${where} points to this server (${expected}).`,
		};
	}
	return {
		status: "wrong-address",
		records: publicRecords,
		expected,
		note: `${where} does not point to this server. It resolves to ${publicRecords.join(", ")}; this server is ${expected}.`,
	};
}
