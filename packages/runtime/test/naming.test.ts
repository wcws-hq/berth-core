import { describe, expect, it } from "vitest";
import { containerName, dnsLabel, scopeName } from "../src";

const ref = (name: string, project = "shop") => ({
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: project,
	environmentSlug: "production",
	name,
});

describe("naming", () => {
	it("produces valid RFC 1123 labels within 63 chars", () => {
		const long = "a".repeat(60);
		const ns = scopeName({ orgSlug: long, projectSlug: long, environmentSlug: long });
		expect(ns.length).toBeLessThanOrEqual(63);
		expect(ns).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
	});

	it("does not collide when long names share a prefix", () => {
		const a = dnsLabel(`${"x".repeat(70)}-one`);
		const b = dnsLabel(`${"x".repeat(70)}-two`);
		expect(a).not.toBe(b);
	});

	it("is deterministic and separates revisions and replicas", () => {
		const r = ref("web");
		expect(containerName(r, "rev_a", 0)).toBe(containerName(r, "rev_a", 0));
		expect(containerName(r, "rev_a", 0)).not.toBe(containerName(r, "rev_b", 0));
		expect(containerName(r, "rev_a", 0)).not.toBe(containerName(r, "rev_a", 1));
	});

	it("always gives a container a valid DNS label, because the edge proxy reaches it by that name", () => {
		const long = {
			workloadId: "svc_1",
			orgSlug: "wcws-internet",
			projectSlug: "personal-projects",
			environmentSlug: "sohaib-blog",
			name: "sohaib-blog",
		};
		const names = [0, 1].flatMap((replica) =>
			["rev_a", "rev_b"].map((rev) => containerName(long, rev, replica)),
		);
		for (const n of names) {
			expect(n.length).toBeLessThanOrEqual(63);
			expect(n).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
		}
		expect(new Set(names).size).toBe(4);
		expect(containerName(long, "rev_a", 0)).toBe(containerName(long, "rev_a", 0));
	});

	it("leaves already-valid short labels unchanged", () => {
		expect(dnsLabel("wcws-acme-shop-production")).toBe("wcws-acme-shop-production");
	});

	it("keeps environments apart when hyphenated slugs flatten to the same string", () => {
		const a = scopeName({ orgSlug: "acme", projectSlug: "web-app", environmentSlug: "prod" });
		const b = scopeName({ orgSlug: "acme", projectSlug: "web", environmentSlug: "app-prod" });
		expect(a).not.toBe(b);
		expect(a).toMatch(/^wcws-acme-web-app-prod-[a-f0-9]{6}$/);
	});
});
