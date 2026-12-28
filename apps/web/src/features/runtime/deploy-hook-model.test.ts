import { describe, expect, it } from "vitest";
import { hookCurl, hookSummary } from "./deploy-hook-model";

describe("deploy hook model", () => {
	it("builds a copyable curl command with the URL quoted", () => {
		expect(hookCurl("https://berth.example.com/hooks/deploy/svc_1/tok")).toBe(
			'curl -X POST "https://berth.example.com/hooks/deploy/svc_1/tok"',
		);
	});

	it("says there is no hook, or that one exists and cannot be shown again", () => {
		expect(hookSummary(undefined)).toMatch(/Loading/);
		expect(hookSummary({ exists: false, createdAt: null })).toBe("No deploy hook yet.");
		const text = hookSummary({ exists: true, createdAt: "2026-01-01T00:00:00Z" });
		expect(text).toMatch(/shown only when it is made/);
	});
});
