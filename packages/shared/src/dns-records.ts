import { z } from "zod";

/** What Berth sets for a host: one A record. It never creates another type and never deletes anything. */
export const DNS_RECORD_COMMENT = "Set by Berth";

/** The record as it is at the provider: where it points and whether Cloudflare proxies it (orange cloud). */
export const DnsRecordStateSchema = z.object({ content: z.string(), proxied: z.boolean() });
export type DnsRecordState = z.infer<typeof DnsRecordStateSchema>;

export const DNS_FIX_STATES = [
	/** No DNS provider token of the organization can see the host's zone (or none is saved). `message` says which. */
	"no_provider",
	/** The organization has DNS providers, but none of a kind that automatic DNS works with yet. */
	"unsupported",
	/** The host is not on the saved service, so Berth will not touch its record. Save the service first. */
	"unsaved",
	/** A record of another type (CNAME, AAAA, HTTPS) or several A records exist on the name. Berth leaves them alone. */
	"conflict",
	/** The provider could not be asked or refused, or the server's address cannot be used. `message` says why. */
	"error",
	/** The record already points at the server. */
	"in_sync",
	/** A record can be created or changed; `action` and `summary` say what. */
	"ready",
] as const;
export type DnsFixState = (typeof DNS_FIX_STATES)[number];

/** What a fix would do for one host, shown next to the DNS check. Never carries a credential. */
export const DomainDnsFixSchema = z.object({
	state: z.enum(DNS_FIX_STATES),
	providerName: z.string().nullable(),
	/** The A record that exists now, null when there is none. */
	current: DnsRecordStateSchema.nullable(),
	/** The address of the service's server, null when it is unknown or unusable. */
	expected: z.string().nullable(),
	action: z.enum(["create", "update"]).nullable(),
	/** One line saying exactly what the fix does, for the button's explanation. Null unless `ready`. */
	summary: z.string().nullable(),
	/** Plain explanation for every state that is not `ready` or `in_sync`. */
	message: z.string().nullable(),
});
export type DomainDnsFix = z.infer<typeof DomainDnsFixSchema>;

export const DNS_FIX_OUTCOMES = ["created", "updated", "unchanged", "skipped", "failed"] as const;

/** What happened to one host when a fix ran (or an automatic creation was tried). */
export const DnsFixResultSchema = z.object({
	host: z.string(),
	outcome: z.enum(DNS_FIX_OUTCOMES),
	providerName: z.string().nullable(),
	before: DnsRecordStateSchema.nullable(),
	after: DnsRecordStateSchema.nullable(),
	message: z.string(),
});
export type DnsFixResult = z.infer<typeof DnsFixResultSchema>;
