import { describe, expect, it } from "vitest";
import type { FieldIssue } from "./issues";
import { serviceTabBadges } from "./tab-badges";

const base = { domains: 0, environmentEntries: 0, issues: [], dirty: false, deploying: false };
const issue = (severity: FieldIssue["severity"]): FieldIssue => ({
	path: "ports.0.container",
	message: "x",
	severity,
	origin: "policy",
});

describe("serviceTabBadges", () => {
	it("shows nothing for a quiet service", () => {
		expect(serviceTabBadges(base)).toEqual({});
	});

	it("counts domains and environment entries", () => {
		const badges = serviceTabBadges({ ...base, domains: 2, environmentEntries: 5 });
		expect(badges.domains).toEqual({ kind: "count", value: 2, label: "domains" });
		expect(badges.environment).toEqual({ kind: "count", value: 5, label: "entries" });
	});

	it("shows a live dot on Deployments while one is running", () => {
		expect(serviceTabBadges({ ...base, deploying: true }).deployments).toEqual({
			kind: "live",
			label: "Deployment in progress",
		});
	});

	it("flags Configuration by the worst thing in the draft: errors, then warnings, then edits", () => {
		expect(serviceTabBadges({ ...base, dirty: true }).configuration).toMatchObject({
			tone: "accent",
		});
		expect(
			serviceTabBadges({ ...base, dirty: true, issues: [issue("warn")] }).configuration,
		).toMatchObject({ tone: "warn", label: "1 to review" });
		expect(
			serviceTabBadges({ ...base, dirty: true, issues: [issue("warn"), issue("error")] })
				.configuration,
		).toMatchObject({ tone: "danger", label: "1 to fix" });
	});
});
