import type { DnsFixResult, DomainDnsFix } from "@wcws/shared";

export type DnsCheckStatus = "ok" | "wrong-address" | "unresolved" | "proxied" | "unknown-address";

type DnsCheckTone = "neutral" | "accent" | "success" | "warn" | "danger";

export interface DnsCheckBadge {
	label: string;
	tone: DnsCheckTone;
}

/** The badge text and colour of a domain check result. */
export function dnsCheckBadge(status: DnsCheckStatus): DnsCheckBadge {
	switch (status) {
		case "ok":
			return { label: "Points here", tone: "success" };
		case "wrong-address":
			return { label: "Wrong address", tone: "danger" };
		case "unresolved":
			return { label: "Not resolved", tone: "warn" };
		case "proxied":
			return { label: "Behind Cloudflare", tone: "accent" };
		case "unknown-address":
			return { label: "Cannot compare", tone: "neutral" };
	}
}

/** The check only makes sense for a host that is filled in. */
export const canCheckHost = (host: string): boolean => host.trim().length > 0;

/** Shown when no DNS provider token can see the host's zone, next to a link to the DNS providers page. */
export const NO_PROVIDER_LINE =
	"Add a Cloudflare token in Settings, DNS providers and Berth can set this record for you.";

/** The label of the one-click fix. */
export const fixButtonLabel = (fix: DomainDnsFix): string =>
	`Fix DNS with ${fix.providerName ?? "your DNS provider"}`;

/** The quiet line for a record that already points at the server. */
export function inSyncLine(fix: DomainDnsFix): string {
	const target = fix.current?.content ?? fix.expected ?? "this server";
	return `Berth sees the record at ${fix.providerName ?? "your DNS provider"}: points to ${target}${fix.current?.proxied ? ", proxied" : ""}`;
}

/** One line per host the fix touched: "example.com: Created the A record." */
export const fixResultLines = (results: readonly DnsFixResult[]): string[] =>
	results.map((r) => `${r.host}: ${r.message}`);

/** The note Berth shows for a record it created or failed to create while saving. Other outcomes say nothing. */
export function dnsNoteText(note: DnsFixResult): { tone: "info" | "warn"; text: string } | null {
	if (note.outcome === "created") {
		return { tone: "info", text: `Berth created the DNS record for ${note.host}.` };
	}
	if (note.outcome === "failed") {
		return { tone: "warn", text: `${note.message} The domain was saved anyway.` };
	}
	return null;
}

/** The notes that belong to a domain row. */
export const dnsNotesFor = (notes: readonly DnsFixResult[], host: string): DnsFixResult[] =>
	notes.filter((n) => n.host.toLowerCase() === host.trim().toLowerCase());
