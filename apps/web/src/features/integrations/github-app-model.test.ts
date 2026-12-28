import { describe, expect, it } from "vitest";
import { githubAppNotice, manifestFormAction, validateOrganizationLogin } from "./github-app-model";

describe("validateOrganizationLogin", () => {
	it("accepts an empty value and real logins", () => {
		expect(validateOrganizationLogin("")).toBeNull();
		expect(validateOrganizationLogin("  acme-inc ")).toBeNull();
	});

	it("rejects values that are not a login", () => {
		for (const bad of ["a b", "-lead", "../x", "a/b", "x".repeat(40)]) {
			expect(validateOrganizationLogin(bad), bad).not.toBeNull();
		}
	});
});

describe("manifestFormAction", () => {
	it("puts the state in the query of the target address", () => {
		const url = new URL(manifestFormAction("https://github.com/settings/apps/new", "a+b/c="));
		expect(url.origin + url.pathname).toBe("https://github.com/settings/apps/new");
		expect(url.searchParams.get("state")).toBe("a+b/c=");
	});
});

describe("githubAppNotice", () => {
	const notice = (query: string) => githubAppNotice(new URLSearchParams(query));

	it("says nothing without a result", () => {
		expect(notice("")).toBeNull();
		expect(notice("githubApp=other")).toBeNull();
	});

	it("reports success, update and a pending request", () => {
		expect(notice("githubApp=installed")?.tone).toBe("success");
		expect(notice("githubApp=updated")?.title).toBe("GitHub App updated");
		expect(notice("githubApp=requested")?.tone).toBe("info");
	});

	it("explains each failure reason and falls back for an unknown one", () => {
		expect(notice("githubApp=error&reason=expired")?.description).toMatch(/expired/);
		expect(notice("githubApp=error&reason=signin")?.description).toMatch(/Sign in/);
		expect(notice("githubApp=error&reason=whatever")?.tone).toBe("error");
	});
});
