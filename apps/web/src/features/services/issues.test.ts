import { describe, expect, it } from "vitest";
import {
	apiErrorToIssues,
	apiFieldErrors,
	groupIssues,
	issuesUnder,
	remapPath,
	violationToIssue,
	visibleIssues,
} from "./issues";

const rows = {
	env: [{ key: "LOG_LEVEL" }, { key: "TZ" }],
	buildArgs: [{ key: "NODE_VERSION" }],
};

describe("remapPath", () => {
	it("maps record keys onto row indexes with the requested cell", () => {
		expect(remapPath("env.TZ", rows, "key")).toBe("env.1.key");
		expect(remapPath("env.TZ", rows, "value")).toBe("env.1.value");
		expect(remapPath("source.build.args.NODE_VERSION", rows)).toBe("source.build.args.0.key");
	});

	it("falls back to the whole table when the key no longer exists", () => {
		expect(remapPath("env.GONE", rows)).toBe("env");
		expect(remapPath("source.build.args.GONE", rows)).toBe("source.build.args");
	});

	it("collapses string-array elements onto their textarea", () => {
		expect(remapPath("command.2", rows)).toBe("command");
		expect(remapPath("args.0", rows)).toBe("args");
		expect(remapPath("health.command.1", rows)).toBe("health.command");
		expect(remapPath("security.capabilitiesAdd.0", rows)).toBe("security.capabilitiesAdd");
	});

	it("leaves row fields and scalars alone", () => {
		expect(remapPath("ports.1.container", rows)).toBe("ports.1.container");
		expect(remapPath("security.profile", rows)).toBe("security.profile");
		expect(remapPath("", rows)).toBe("");
	});
});

describe("violationToIssue", () => {
	it("keeps the severity and tags the origin", () => {
		expect(
			violationToIssue(
				{ code: "ENV_LOOKS_SECRET", severity: "warn", path: "env.TZ", message: "looks secret" },
				rows,
			),
		).toEqual({
			path: "env.1.key",
			message: "looks secret",
			severity: "warn",
			origin: "policy",
			code: "ENV_LOOKS_SECRET",
		});
		expect(
			violationToIssue(
				{ code: "REPLICAS_EXCEEDED", severity: "error", path: "replicas", message: "too many" },
				rows,
			).severity,
		).toBe("error");
	});
});

describe("apiErrorToIssues", () => {
	it("strips the spec prefix from input paths and maps rows", () => {
		const issues = apiErrorToIssues(
			{
				code: "BAD_REQUEST",
				message: "Invalid input",
				issues: [
					{ path: "spec.ports.0.container", message: "Too big" },
					{ path: "name", message: "lowercase letters" },
					{ path: "spec.env.TZ", message: "too long" },
				],
			},
			rows,
		);
		expect(issues.map((i) => [i.path, i.origin])).toEqual([
			["ports.0.container", "api"],
			["name", "api"],
			["env.1.value", "api"],
		]);
	});

	it("turns a pathless failure into one form-wide error", () => {
		expect(
			apiErrorToIssues({ code: "POLICY_VIOLATION", message: "Spec rejected", issues: [] }, rows),
		).toEqual([{ path: "", message: "Spec rejected", severity: "error", origin: "api" }]);
	});
});

describe("grouping and visibility", () => {
	const issues = [
		{ path: "ports.0.container", message: "a", severity: "error", origin: "form" },
		{ path: "ports.1.container", message: "b", severity: "warn", origin: "policy" },
		{ path: "replicas", message: "c", severity: "error", origin: "form" },
	] as const;

	it("collects issues below a prefix", () => {
		const map = groupIssues(issues);
		expect(issuesUnder(map, "ports").map((i) => i.message)).toEqual(["a", "b"]);
		expect(issuesUnder(map, "port")).toEqual([]);
	});

	it("hides unrevealed form errors but always shows policy and API issues", () => {
		const shown = visibleIssues(issues, (p) => p === "replicas");
		expect(shown.map((i) => i.message)).toEqual(["b", "c"]);
	});
});

describe("apiFieldErrors", () => {
	it("keeps the first message per field", () => {
		expect(
			apiFieldErrors({
				code: "BAD_REQUEST",
				message: "Invalid input",
				issues: [
					{ path: "name", message: "too long" },
					{ path: "name", message: "second" },
					{ path: "slug", message: "bad" },
				],
			}),
		).toEqual({ name: "too long", slug: "bad" });
	});

	it("blames a conflict on the named field and everything else on the form", () => {
		const conflict = { code: "CONFLICT", message: "Slug taken", issues: [] };
		expect(apiFieldErrors(conflict, "slug")).toEqual({ slug: "Slug taken" });
		expect(apiFieldErrors(conflict)).toEqual({ "": "Slug taken" });
		expect(apiFieldErrors({ code: undefined, message: "Boom", issues: [] }, "slug")).toEqual({
			"": "Boom",
		});
	});
});
