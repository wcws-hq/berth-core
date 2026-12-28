import { describe, expect, it } from "vitest";
import {
	cloneNameError,
	cloneNotice,
	suggestCopyName,
	summarizeEnvironmentClone,
} from "./clone-model";

describe("suggestCopyName", () => {
	it("appends -copy, then counts up past taken names", () => {
		expect(suggestCopyName("web", [])).toBe("web-copy");
		expect(suggestCopyName("web", ["web-copy"])).toBe("web-copy-2");
		expect(suggestCopyName("web", ["web-copy", "web-copy-2", "web"])).toBe("web-copy-3");
	});
	it("keeps a long name within 48 characters and never ends a stem with a dash", () => {
		const name = `${"a".repeat(40)}-tail-end`;
		const out = suggestCopyName(name, []);
		expect(out.length).toBeLessThanOrEqual(48);
		expect(out.endsWith("-copy")).toBe(true);
		expect(out).not.toContain("--");
		const crowded = suggestCopyName("a".repeat(48), [`${"a".repeat(43)}-copy`]);
		expect(crowded.length).toBeLessThanOrEqual(48);
		expect(crowded).toBe(`${"a".repeat(41)}-copy-2`);
	});
});

describe("cloneNameError", () => {
	it("accepts a valid free name", () => {
		expect(cloneNameError("api-copy", ["api"])).toBeNull();
	});
	it("rejects blank, invalid and taken names", () => {
		expect(cloneNameError("  ", [])).toMatch(/name/);
		expect(cloneNameError("Not A Slug", [])).toMatch(/lowercase/);
		expect(cloneNameError("-x", [])).toMatch(/lowercase/);
		expect(cloneNameError("api", ["api"])).toMatch(/already exists/);
	});
});

describe("cloneNotice", () => {
	it("is empty for a plain copy", () => {
		expect(
			cloneNotice({ name: "web", domainClashes: [], missingSecrets: [], publishedPortsDropped: 0 }),
		).toEqual({ lines: [], needsSecrets: false });
	});
	it("explains renamed domains, dropped certificates, missing secrets and ports", () => {
		const notice = cloneNotice({
			name: "web",
			domainClashes: [
				{ from: "shop.example.com", to: "shop-copy.example.com", certificateDropped: true },
				{ from: "api.example.com", to: "api-copy.example.com", certificateDropped: false },
			],
			missingSecrets: ["DB_PASS", "SMTP_PASS"],
			publishedPortsDropped: 1,
		});
		expect(notice.needsSecrets).toBe(true);
		expect(notice.lines).toHaveLength(4);
		expect(notice.lines[0]).toContain("shop-copy.example.com");
		expect(notice.lines[0]).toContain("certificate");
		expect(notice.lines[1]).not.toContain("certificate");
		expect(notice.lines[2]).toContain("DB_PASS, SMTP_PASS");
		expect(notice.lines[2]).toContain("these secrets");
		expect(notice.lines[3]).toContain("1 published host port was");
	});
	it("uses the singular for one secret", () => {
		const { lines } = cloneNotice({
			name: "web",
			domainClashes: [],
			missingSecrets: ["DB_PASS"],
			publishedPortsDropped: 0,
		});
		expect(lines[0]).toContain("this secret");
	});
});

describe("summarizeEnvironmentClone", () => {
	it("totals services, distinct missing secrets and renamed domains, and lists only services needing attention", () => {
		const summary = summarizeEnvironmentClone([
			{
				name: "web",
				domainClashes: [
					{ from: "a.example.com", to: "a-copy.example.com", certificateDropped: false },
				],
				missingSecrets: ["DB_PASS"],
				publishedPortsDropped: 0,
			},
			{ name: "worker", domainClashes: [], missingSecrets: [], publishedPortsDropped: 0 },
			{
				name: "api",
				domainClashes: [],
				missingSecrets: ["DB_PASS", "API_KEY"],
				publishedPortsDropped: 0,
			},
		]);
		expect(summary.services).toBe(3);
		expect(summary.renamedDomains).toBe(1);
		expect(summary.missingSecrets).toEqual(["API_KEY", "DB_PASS"]);
		expect(summary.attention.map((a) => a.name)).toEqual(["web", "api"]);
	});
	it("handles an environment without services", () => {
		expect(summarizeEnvironmentClone([])).toEqual({
			services: 0,
			attention: [],
			missingSecrets: [],
			renamedDomains: 0,
		});
	});
});
