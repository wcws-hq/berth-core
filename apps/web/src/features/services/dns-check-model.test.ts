import type { DnsFixResult, DomainDnsFix } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	canCheckHost,
	type DnsCheckStatus,
	dnsCheckBadge,
	dnsNotesFor,
	dnsNoteText,
	fixButtonLabel,
	fixResultLines,
	inSyncLine,
} from "./dns-check-model";

describe("dnsCheckBadge", () => {
	it.each([
		["ok", "Points here", "success"],
		["wrong-address", "Wrong address", "danger"],
		["unresolved", "Not resolved", "warn"],
		["proxied", "Behind Cloudflare", "accent"],
		["unknown-address", "Cannot compare", "neutral"],
	] as [DnsCheckStatus, string, string][])("labels %s", (status, label, tone) => {
		expect(dnsCheckBadge(status)).toEqual({ label, tone });
	});
});

describe("canCheckHost", () => {
	it("needs a non-blank host", () => {
		expect(canCheckHost("")).toBe(false);
		expect(canCheckHost("   ")).toBe(false);
		expect(canCheckHost("shop.example.com")).toBe(true);
	});
});

const fix = (over: Partial<DomainDnsFix>): DomainDnsFix => ({
	state: "in_sync",
	providerName: "Cloudflare production",
	current: { content: "93.184.216.34", proxied: false },
	expected: "93.184.216.34",
	action: null,
	summary: null,
	message: null,
	...over,
});

const result = (over: Partial<DnsFixResult>): DnsFixResult => ({
	host: "example.com",
	outcome: "created",
	providerName: "Cloudflare production",
	before: null,
	after: null,
	message: "Created the A record.",
	...over,
});

describe("fix lines", () => {
	it("names the provider on the button and in the in-sync line", () => {
		expect(fixButtonLabel(fix({}))).toBe("Fix DNS with Cloudflare production");
		expect(inSyncLine(fix({}))).toBe(
			"Berth sees the record at Cloudflare production: points to 93.184.216.34",
		);
	});

	it("says proxied only for a proxied record, and reads the address from the record", () => {
		expect(inSyncLine(fix({ current: { content: "93.184.216.34", proxied: true } }))).toMatch(
			/, proxied$/,
		);
		expect(
			inSyncLine(fix({ current: { content: "10.0.0.5", proxied: false }, expected: "1.1.1.1" })),
		).toMatch(/points to 10\.0\.0\.5$/);
	});

	it("lists one line per host the fix touched", () => {
		expect(
			fixResultLines([
				result({}),
				result({ host: "www.example.com", message: "Already correct." }),
			]),
		).toEqual(["example.com: Created the A record.", "www.example.com: Already correct."]);
	});
});

describe("notes after saving", () => {
	it("tells quietly about a created record and warns about a failed one", () => {
		expect(dnsNoteText(result({}))).toEqual({
			tone: "info",
			text: "Berth created the DNS record for example.com.",
		});
		expect(
			dnsNoteText(result({ outcome: "failed", message: "Cloudflare refused the request." })),
		).toEqual({
			tone: "warn",
			text: "Cloudflare refused the request. The domain was saved anyway.",
		});
		for (const outcome of ["updated", "unchanged", "skipped"] as const) {
			expect(dnsNoteText(result({ outcome }))).toBeNull();
		}
	});

	it("matches notes to a domain row by host, ignoring case and spaces", () => {
		const notes = [result({}), result({ host: "shop.example.com" })];
		expect(dnsNotesFor(notes, " Example.com ")).toEqual([notes[0]]);
		expect(dnsNotesFor(notes, "other.org")).toEqual([]);
	});
});
