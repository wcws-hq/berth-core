import { isIP } from "node:net";
import type { Keyring } from "@wcws/crypto";
import { type Database, dnsProvider } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	classifyAddress,
	DNS_RECORD_COMMENT,
	type DnsFixResult,
	type DnsRecordState,
	type DomainDnsFix,
	effectiveRedirects,
	type ServiceSpec,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import type { OutboundFetch } from "../../safe-fetch";
import { resolvableName } from "../service/domain-check";
import { CloudflareApi, type CloudflareRecord } from "./cloudflare";
import { openCredentials } from "./service";

const log = getLogger("dns-provider.records");

/** Types that make a host's traffic go somewhere an A record cannot fix. Berth leaves them alone. */
const BLOCKING_TYPES: readonly string[] = ["CNAME", "AAAA", "HTTPS", "SVCB"];

export type RecordsEnv = {
	db: Database;
	keyring: Keyring;
	organizationId: string;
	fetcher?: OutboundFetch;
};

type CloudflareProvider = { id: string; name: string; api: CloudflareApi };

/** What a fix would do, with what applying it needs. Only `view` ever leaves this module. */
export type HostPlan = {
	host: string;
	view: DomainDnsFix;
	/** True when `error` is about the provider (worth a warning), not about the server's address. */
	providerFailure: boolean;
	target?: { api: CloudflareApi; zoneId: string; recordId?: string; expected: string };
};

const fix = (
	state: DomainDnsFix["state"],
	extra: Partial<Omit<DomainDnsFix, "state">> = {},
): DomainDnsFix => ({
	providerName: null,
	current: null,
	expected: null,
	action: null,
	summary: null,
	message: null,
	...extra,
	state,
});

/** Candidate zone names of a host, longest first: `a.b.example.com` gives itself, `b.example.com`, `example.com`. */
function zoneCandidates(host: string): string[] {
	const labels = host.replace(/^\*\./, "").split(".");
	return labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
}

/** The address Berth may put in an A record: a public IPv4 address. */
function usableAddress(expected: string | null): string | null {
	return expected !== null && isIP(expected) === 4 && classifyAddress(expected) === "public"
		? expected
		: null;
}

/**
 * Reads and sets A records at the organization's DNS providers (Cloudflare for now). It looks at the provider's own
 * records, which is the only way to see a proxied record's real target, and only ever creates an A record or changes
 * the address of the one A record that is there: nothing is deleted, and a name with a CNAME, AAAA, HTTPS or several A
 * records is reported as a conflict and left alone. One instance caches what it learned, so make one per operation.
 */
export class DnsRecords {
	private loaded: Promise<{ cloudflare: CloudflareProvider[]; others: number }> | undefined;
	private readonly zones = new Map<string, Promise<{ id: string; name: string } | null>>();
	private readonly broken = new Map<string, string>();

	constructor(private readonly env: RecordsEnv) {}

	private providers() {
		this.loaded ??= (async () => {
			const rows = await this.env.db
				.select()
				.from(dnsProvider)
				.where(eq(dnsProvider.organizationId, this.env.organizationId));
			const cloudflare: CloudflareProvider[] = [];
			let others = 0;
			for (const row of rows.sort((a, b) => a.name.localeCompare(b.name))) {
				if (row.kind !== "cloudflare") {
					others++;
					continue;
				}
				try {
					const auth = openCredentials(this.env.keyring, row);
					if (auth.kind === "cloudflare") {
						cloudflare.push({
							id: row.id,
							name: row.name,
							api: new CloudflareApi(auth.credentials.apiToken, this.env.fetcher),
						});
					}
				} catch (err) {
					log.error(
						{ err, dnsProviderId: row.id },
						"skipping a DNS provider whose credentials cannot be opened",
					);
					this.broken.set(row.id, "Its credentials could not be read. Save the token again.");
				}
			}
			return { cloudflare, others };
		})();
		return this.loaded;
	}

	/** The Cloudflare provider that sees the longest-named zone of `host`, with that zone. */
	private async findZone(
		host: string,
		providers: readonly CloudflareProvider[],
	): Promise<{ provider: CloudflareProvider; zone: { id: string; name: string } } | null> {
		for (const candidate of zoneCandidates(host)) {
			const answers = await Promise.all(
				providers.map(async (p) => {
					if (this.broken.has(p.id)) return null;
					const key = `${p.id}|${candidate}`;
					let pending = this.zones.get(key);
					if (!pending) {
						pending = p.api.zone(candidate);
						this.zones.set(key, pending);
					}
					try {
						return await pending;
					} catch (err) {
						// A token Cloudflare rejects is rejected for every name: stop asking it.
						this.broken.set(
							p.id,
							err instanceof AppError ? err.message : "Cloudflare could not be asked.",
						);
						return null;
					}
				}),
			);
			const at = answers.findIndex((z) => z !== null);
			const zone = answers[at];
			const provider = providers[at];
			if (zone && provider) return { provider, zone };
		}
		return null;
	}

	/** What a fix would do for one host. `onService` is whether the host belongs to the saved service. Never throws. */
	async plan(host: string, expected: string | null, onService: boolean): Promise<HostPlan> {
		const name = host.toLowerCase();
		const out = (view: DomainDnsFix, providerFailure = false): HostPlan => ({
			host: name,
			view,
			providerFailure,
		});
		if (!onService) {
			return out(
				fix("unsaved", {
					expected,
					message: "Save this domain on the service first. Then Berth can set its DNS record.",
				}),
			);
		}
		try {
			const { cloudflare, others } = await this.providers();
			if (cloudflare.length === 0) {
				return others > 0
					? out(
							fix("unsupported", {
								expected,
								message:
									"Automatic DNS is available for Cloudflare. Your saved DNS providers are used for certificates only.",
							}),
						)
					: out(
							fix("no_provider", {
								expected,
								message:
									"Add a Cloudflare token in Settings, DNS providers and Berth can set this record for you.",
							}),
						);
			}
			const address = usableAddress(expected);
			if (address === null) {
				return out(
					fix("error", {
						message:
							"This server's public address is unknown or is not a public IPv4 address, so Berth cannot set a record that points to it.",
					}),
				);
			}
			const found = await this.findZone(name, cloudflare);
			if (!found) {
				const reasons = [...this.broken.values()];
				if (reasons.length === cloudflare.length) {
					return out(
						fix("error", {
							expected: address,
							message: reasons[0] ?? "Cloudflare could not be asked.",
						}),
						true,
					);
				}
				return out(
					fix("no_provider", {
						expected: address,
						message: `None of your Cloudflare tokens can see the DNS zone for ${name}. Add a token with Zone: DNS: Edit and Zone: Zone: Read for that zone in Settings, DNS providers.`,
					}),
				);
			}
			const { provider, zone } = found;
			const records = await provider.api.recordsNamed(zone.id, name);
			const base = { providerName: provider.name, expected: address };
			const blocking = [
				...new Set(records.filter((r) => BLOCKING_TYPES.includes(r.type)).map((r) => r.type)),
			];
			const addresses = records.filter((r) => r.type === "A");
			if (blocking.length > 0 || addresses.length > 1) {
				const what =
					blocking.length > 0
						? `a ${blocking.join(" and ")} record`
						: `${addresses.length} A records`;
				return out(
					fix("conflict", {
						...base,
						message: `${name} already has ${what} at Cloudflare. Berth only manages a single A record, so it leaves this name alone. Change it in Cloudflare, or remove the extra records, then check again.`,
					}),
				);
			}
			const existing: CloudflareRecord | undefined = addresses[0];
			const target = { api: provider.api, zoneId: zone.id, expected: address };
			if (!existing) {
				return {
					...out(
						fix("ready", {
							...base,
							action: "create",
							summary: `Create A record ${name} to ${address}, proxied`,
						}),
					),
					target,
				};
			}
			const current = { content: existing.content, proxied: existing.proxied };
			if (existing.content === address) return out(fix("in_sync", { ...base, current }));
			return {
				...out(
					fix("ready", {
						...base,
						current,
						action: "update",
						summary: `Change A record ${name} from ${existing.content} to ${address}${existing.proxied ? ", proxied" : ""}`,
					}),
				),
				target: { ...target, recordId: existing.id },
			};
		} catch (err) {
			if (err instanceof AppError) return out(fix("error", { message: err.message }), true);
			log.error({ err }, "planning a DNS record failed");
			return out(
				fix("error", { message: "The DNS provider could not be asked. See the server logs." }),
				true,
			);
		}
	}

	/**
	 * Carry a plan out. With `updates` off only a missing record is created: a record that exists and points elsewhere
	 * may belong to another site, so only a person's click changes it. Never throws.
	 */
	async apply(plan: HostPlan, mode: { updates: boolean }): Promise<DnsFixResult> {
		const { view, host, target } = plan;
		const result = (
			outcome: DnsFixResult["outcome"],
			message: string,
			after: DnsRecordState | null = null,
		): DnsFixResult => ({
			host,
			outcome,
			providerName: view.providerName,
			before: view.current,
			after,
			message,
		});
		if (view.state === "in_sync") {
			return result(
				"unchanged",
				`${host} already points to ${view.expected ?? "this server"}.`,
				view.current,
			);
		}
		if (view.state !== "ready" || !target || !view.action) {
			return result("skipped", view.message ?? "Nothing was changed.");
		}
		if (view.action === "update" && !mode.updates) {
			return result(
				"skipped",
				`${host} has an A record that points elsewhere. Berth does not change it by itself: use Fix DNS if it should point to this server.`,
			);
		}
		try {
			if (view.action === "create") {
				await target.api.createA(target.zoneId, {
					name: host,
					content: target.expected,
					proxied: true,
					comment: DNS_RECORD_COMMENT,
				});
				return result("created", `Created the A record for ${host}: ${target.expected}, proxied.`, {
					content: target.expected,
					proxied: true,
				});
			}
			if (!target.recordId || !view.current)
				return result("skipped", "The record to change could not be identified.");
			await target.api.setContent(target.zoneId, target.recordId, target.expected);
			return result(
				"updated",
				`Changed the A record for ${host} from ${view.current.content} to ${target.expected}.`,
				{ content: target.expected, proxied: view.current.proxied },
			);
		} catch (err) {
			if (err instanceof AppError) return result("failed", err.message);
			log.error({ err }, "applying a DNS record failed");
			return result("failed", "The DNS provider could not be changed. See the server logs.");
		}
	}
}

/** Hosts of a service whose records Berth may manage: its domains and the www counterparts of its www redirect. */
function manageableHosts(spec: Pick<ServiceSpec, "domains" | "redirects" | "wwwRedirect">): {
	hosts: string[];
	pairs: Array<{ canonical: string; counterpart: string }>;
} {
	const valid = (host: string): boolean => {
		try {
			resolvableName(host);
			return true;
		} catch {
			return false;
		}
	};
	const pairs = effectiveRedirects(spec)
		.filter((r) => r.origin === "www")
		.flatMap((r) => {
			const canonical = new URL(r.toUrl).hostname;
			return valid(canonical) && valid(r.fromHost) ? [{ canonical, counterpart: r.fromHost }] : [];
		});
	const hosts = [
		...spec.domains.map((d) => d.host.toLowerCase()).filter(valid),
		...pairs.map((p) => p.counterpart),
	];
	return { hosts: [...new Set(hosts)], pairs };
}

/**
 * The hosts a fix of `host` covers: the host itself and the www counterpart of its www redirect. Empty when the host is
 * not a domain of the service, which is how a request to edit any other name in the zone is refused.
 */
export function hostsToFix(
	spec: Pick<ServiceSpec, "domains" | "redirects" | "wwwRedirect">,
	host: string,
): string[] {
	const name = host.trim().toLowerCase();
	const { hosts, pairs } = manageableHosts(spec);
	if (!hosts.includes(name)) return [];
	const others = pairs.flatMap((p) =>
		p.canonical === name ? [p.counterpart] : p.counterpart === name ? [p.canonical] : [],
	);
	return [...new Set([name, ...others])];
}

/** A save or a deployment waits for automatic DNS at most this long, and looks at no more hosts than this. */
const AUTO_BUDGET_MS = 25_000;
const AUTO_MAX_HOSTS = 10;

/**
 * Create the records that are missing for a saved or deployed service. A record that exists is never changed, and a
 * failure is a note, not an error: saving and deploying go on. Returns only what is worth telling: records created
 * and attempts that failed.
 */
export async function createMissingRecords(
	records: DnsRecords,
	spec: Pick<ServiceSpec, "domains" | "redirects" | "wwwRedirect">,
	expected: string | null,
): Promise<DnsFixResult[]> {
	const out: DnsFixResult[] = [];
	const deadline = Date.now() + AUTO_BUDGET_MS;
	const hosts = manageableHosts(spec)
		.hosts.filter((h) => !h.startsWith("*."))
		.slice(0, AUTO_MAX_HOSTS);
	for (const host of hosts) {
		if (Date.now() > deadline) break;
		const plan = await records.plan(host, expected, true);
		if (plan.view.state === "ready" && plan.view.action === "create") {
			out.push(await records.apply(plan, { updates: false }));
		} else if (plan.providerFailure) {
			out.push({
				host,
				outcome: "failed",
				providerName: plan.view.providerName,
				before: null,
				after: null,
				message: plan.view.message ?? "The DNS provider could not be asked.",
			});
		}
	}
	return out;
}
