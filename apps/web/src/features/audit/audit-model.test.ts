import { describe, expect, it } from "vitest";
import {
	ANY,
	type AuditEntry,
	actionLabel,
	actionTone,
	csvCell,
	EMPTY_FILTERS,
	entriesToCsv,
	entriesToJson,
	hasActiveFilters,
	RESOURCE_TYPES,
	toAuditQuery,
} from "./audit-model";

const entry: AuditEntry = {
	id: "aud_1",
	seq: 7,
	ts: "2030-01-02T03:04:05.000Z",
	action: "member.invite",
	actorType: "user",
	actorId: "usr_1",
	actorLabel: "ada@example.com",
	resourceType: "invitation",
	resourceId: "abcd",
	resourceName: 'He said "hi", ok',
	metadata: { role: "viewer" },
	ip: "127.0.0.1",
	requestId: "req_1",
	hash: "deadbeef",
};

describe("toAuditQuery", () => {
	it("omits unset filters", () => {
		expect(toAuditQuery(EMPTY_FILTERS)).toEqual({ ok: true, query: {} });
		expect(hasActiveFilters(EMPTY_FILTERS)).toBe(false);
	});

	it("maps filters and trims search", () => {
		const res = toAuditQuery({
			...EMPTY_FILTERS,
			action: "role.create",
			resourceType: "role",
			actorId: "usr_9",
			search: "  ada ",
		});
		expect(res).toEqual({
			ok: true,
			query: { action: "role.create", resourceType: "role", actorId: "usr_9", search: "ada" },
		});
	});

	it("turns whole days into an inclusive local range", () => {
		const res = toAuditQuery({ ...EMPTY_FILTERS, from: "2030-03-01", to: "2030-03-01" });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const from = new Date(res.query.from ?? "");
			const to = new Date(res.query.to ?? "");
			expect(from.getHours()).toBe(0);
			expect(to.getHours()).toBe(23);
			expect(to.getTime() - from.getTime()).toBe(24 * 3600 * 1000 - 1);
		}
	});

	it("rejects reversed and malformed ranges and ignores unknown actions", () => {
		expect(toAuditQuery({ ...EMPTY_FILTERS, from: "2030-03-02", to: "2030-03-01" }).ok).toBe(false);
		expect(toAuditQuery({ ...EMPTY_FILTERS, from: "yesterday" }).ok).toBe(false);
		expect(toAuditQuery({ ...EMPTY_FILTERS, action: "not.an.action" })).toEqual({
			ok: true,
			query: {},
		});
		expect(hasActiveFilters({ ...EMPTY_FILTERS, actorId: "usr_1" })).toBe(true);
		expect(ANY).toBe("any");
	});
});

describe("export", () => {
	it("escapes CSV and neutralises formulas", () => {
		expect(csvCell('a,"b"')).toBe('"a,""b"""');
		expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
		expect(csvCell(null)).toBe("");
		expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
	});

	it("writes a header and one row per entry", () => {
		const csv = entriesToCsv([entry]);
		const [header, row] = csv.split("\r\n");
		expect(header?.startsWith("seq,ts,action")).toBe(true);
		expect(row).toContain("member.invite");
		expect(row).toContain('"He said ""hi"", ok"');
		expect(JSON.parse(entriesToJson([entry]))).toEqual([entry]);
	});
});

describe("actionTone", () => {
	it("flags destructive and failed actions", () => {
		expect(actionTone("auth.login_failed")).toBe("danger");
		expect(actionTone("project.delete")).toBe("danger");
		expect(actionTone("secret.reveal")).toBe("warn");
		expect(actionTone("certificate.reveal_key")).toBe("warn");
		expect(actionTone("certificate.create")).toBe("success");
		expect(actionTone("certificate.delete")).toBe("danger");
		expect(actionTone("auth.login")).toBe("info");
		expect(actionTone("project.create")).toBe("success");
		expect(actionTone("project.update")).toBe("neutral");
	});

	it("reads the schedule and notification actions", () => {
		expect(actionTone("schedule.create")).toBe("success");
		expect(actionTone("schedule.delete")).toBe("danger");
		expect(actionTone("schedule.run")).toBe("neutral");
		expect(actionTone("notification.channel_create")).toBe("success");
		expect(actionTone("notification.channel_delete")).toBe("danger");
		expect(actionTone("notification.rule_delete")).toBe("danger");
		expect(actionTone("notification.channel_test")).toBe("neutral");
	});
});

describe("actionLabel", () => {
	it("gives the single sign-on, DNS provider and branding actions a sentence", () => {
		for (const action of [
			"auth.sso_provisioned",
			"auth.sso_linked",
			"auth.sso_unlinked",
			"auth.password_reset_issue",
			"auth.password_reset_redeem",
			"auth.password_reset_failed",
			"auth.2fa_reset",
			"dnsProvider.create",
			"dnsProvider.update",
			"dnsProvider.delete",
			"dnsProvider.test",
			"sso.provider_create",
			"sso.provider_update",
			"sso.provider_delete",
			"sso.provider_test",
			"sso.enforce_update",
			"branding.update",
			"branding.asset_update",
			"branding.asset_delete",
		]) {
			expect(actionLabel(action)).not.toBe(action);
		}
		expect(actionLabel("service.deploy")).toBe("service.deploy");
	});

	it("lists the new resource types in the filter and tones the enforce switch as a warning", () => {
		expect(RESOURCE_TYPES).toContain("dnsProvider");
		expect(RESOURCE_TYPES).toContain("ssoProvider");
		expect(actionTone("sso.enforce_update")).toBe("warn");
		expect(actionTone("dnsProvider.delete")).toBe("danger");
		expect(actionTone("sso.provider_create")).toBe("success");
	});
});
