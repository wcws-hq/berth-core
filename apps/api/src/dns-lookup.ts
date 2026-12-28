import { Resolver } from "node:dns/promises";

/** How long one resolver query may take before it counts as unanswered. */
export const DNS_QUERY_TIMEOUT_MS = 3000;

/** What the domain check needs from DNS: the address records of a name. Replaceable so tests never touch the network. */
export type DnsLookup = {
	resolve4(host: string): Promise<string[]>;
	resolve6(host: string): Promise<string[]>;
};

/** The machine's own resolver configuration, one try per query, no search domains. */
export function createSystemDnsLookup(): DnsLookup {
	const resolver = new Resolver({ timeout: DNS_QUERY_TIMEOUT_MS, tries: 1 });
	return {
		resolve4: (host) => resolver.resolve4(host),
		resolve6: (host) => resolver.resolve6(host),
	};
}
