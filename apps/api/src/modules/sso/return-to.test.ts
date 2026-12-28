import { describe, expect, it } from "vitest";
import { safeReturnTo } from "./login";

describe("safeReturnTo", () => {
	it("keeps same-site paths, with their query and fragment", () => {
		for (const next of [
			"/",
			"/projects",
			"/projects/p_1/services?tab=logs&x=1",
			"/settings/security#sso",
			"/a%20b",
			"/%2F%2Fnot-a-host",
			"/%09/not-a-host",
			"/%5Cnot-a-host",
		]) {
			expect(safeReturnTo(next), next).toBe(next);
		}
	});

	it("refuses every control character, which browsers drop or treat as a separator", () => {
		for (const next of [
			"/\t/evil.example",
			"/\n/evil.example",
			"/\r/evil.example",
			"/\u0000/evil.example",
			"/\u000b/evil.example",
			"/\u001f/evil.example",
			"/\u007f/evil.example",
			"/ok\tpath",
			"\t//evil.example",
			"/ok\n",
		]) {
			expect(safeReturnTo(next), JSON.stringify(next)).toBe("/");
		}
	});

	it("refuses anything that resolves to another origin", () => {
		for (const next of [
			"//evil.example",
			"//evil.example/path",
			"///evil.example",
			"/\\evil.example",
			"/\\/evil.example",
			"\\\\evil.example",
			"https://evil.example",
			"http://evil.example/",
			"javascript:alert(1)",
			"data:text/html,x",
			"evil.example",
			"",
			"?x=1",
			"#frag",
		]) {
			expect(safeReturnTo(next), next).toBe("/");
		}
		expect(safeReturnTo(undefined)).toBe("/");
	});

	it("refuses a double slash that only appears once dot segments are removed", () => {
		for (const next of ["/.//evil.example", "/a/..//evil.example", "/./%2e//evil.example"]) {
			expect(safeReturnTo(next), next).toBe("/");
		}
	});

	it("never lands on an API path, however it is written", () => {
		for (const next of ["/api/trpc", "/api/auth/sso/start", "/x/../api/trpc", "/%2e%2e/api/x"]) {
			expect(safeReturnTo(next), next).toBe("/");
		}
	});

	it("always returns a path that starts with exactly one slash", () => {
		for (const next of ["/a", "/a/../b", "/./b?x=//evil.example", "/b#//evil.example"]) {
			const out = safeReturnTo(next);
			expect(out.startsWith("/") && !out.startsWith("//"), next).toBe(true);
		}
	});
});
