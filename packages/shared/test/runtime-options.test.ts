import { describe, expect, it } from "vitest";
import {
	BuildConfigSchema,
	DesiredWorkloadSchema,
	effectiveRunAs,
	evaluateDesiredWorkload,
	evaluateServiceSpecPolicy,
	hasErrors,
	isReservedNetworkName,
	kubernetesUnsupportedViolations,
	type ServiceSpec,
	ServiceSpecSchema,
} from "../src";

const spec = (over: Record<string, unknown> = {}) =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginx:1.27.2" },
		nodeId: "nod_1",
		ports: [{ container: 80 }],
		...over,
	});

const parseError = (over: Record<string, unknown>): string => {
	const r = ServiceSpecSchema.safeParse({
		source: { type: "image", image: "nginx:1.27.2" },
		nodeId: "nod_1",
		...over,
	});
	return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
};

const codes = (s: ServiceSpec, ctx = {}) => evaluateServiceSpecPolicy(s, ctx).map((v) => v.code);

describe("ulimits", () => {
	it("accepts valid limits and defaults to none", () => {
		expect(spec().ulimits).toEqual([]);
		expect(spec({ ulimits: [{ name: "nofile", soft: 1024, hard: 65536 }] }).ulimits).toHaveLength(
			1,
		);
	});

	it("requires soft <= hard, whole non-negative numbers and known names", () => {
		expect(parseError({ ulimits: [{ name: "nofile", soft: 10, hard: 5 }] })).toMatch(/soft/);
		expect(parseError({ ulimits: [{ name: "nofile", soft: -1, hard: 5 }] })).not.toBe("");
		expect(parseError({ ulimits: [{ name: "nofile", soft: 1.5, hard: 5 }] })).not.toBe("");
		expect(parseError({ ulimits: [{ name: "bogus", soft: 1, hard: 5 }] })).not.toBe("");
		expect(spec({ ulimits: [{ name: "core", soft: 0, hard: 0 }] }).ulimits[0]?.hard).toBe(0);
	});

	it("allows each name once and at most 16 entries", () => {
		const one = { name: "nofile", soft: 1, hard: 2 };
		expect(parseError({ ulimits: [one, one] })).toMatch(/once/);
		const names = [
			"nofile",
			"nproc",
			"core",
			"memlock",
			"stack",
			"as",
			"cpu",
			"fsize",
			"locks",
			"sigpending",
			"msgqueue",
			"nice",
			"rtprio",
		];
		expect(
			spec({ ulimits: names.map((name) => ({ name, soft: 1, hard: 2 })) }).ulimits,
		).toHaveLength(13);
	});
});

describe("restartPolicy, user, hostname", () => {
	it("defaults the restart policy to unless-stopped and accepts the four values", () => {
		expect(spec().restartPolicy).toBe("unless-stopped");
		for (const p of ["no", "on-failure", "always", "unless-stopped"]) {
			expect(spec({ restartPolicy: p }).restartPolicy).toBe(p);
		}
		expect(parseError({ restartPolicy: "sometimes" })).not.toBe("");
	});

	it("takes a numeric uid or uid:gid only", () => {
		expect(spec({ user: "1000" }).user).toBe("1000");
		expect(spec({ user: "1000:2000" }).user).toBe("1000:2000");
		for (const bad of ["root", "1000:", ":1", "1000:grp", "-1", "1 0", "1000:2000:3"]) {
			expect(parseError({ user: bad }), bad).not.toBe("");
		}
	});

	it("takes one DNS label as hostname", () => {
		expect(spec({ hostname: "app-1" }).hostname).toBe("app-1");
		for (const bad of ["App", "a.b", "-a", "a-", "", "a_b", "x".repeat(64)]) {
			expect(parseError({ hostname: bad }), bad).not.toBe("");
		}
	});
});

describe("extraNetworks", () => {
	it("is empty by default, restricted to a network name charset, unique, at most 8", () => {
		expect(spec().extraNetworks).toEqual([]);
		expect(spec({ extraNetworks: ["shared-db", "net_2.x"] }).extraNetworks).toHaveLength(2);
		for (const bad of ["-lead", "a b", "container:abc", "a/b", "a;b", ""]) {
			expect(parseError({ extraNetworks: [bad] }), bad).not.toBe("");
		}
		expect(parseError({ extraNetworks: ["a", "a"] })).toMatch(/once/);
		const nine = Array.from({ length: 9 }, (_, i) => `n${i}`);
		expect(parseError({ extraNetworks: nine })).not.toBe("");
	});
});

describe("build argSecrets", () => {
	const build = (over: Record<string, unknown>) =>
		BuildConfigSchema.safeParse({ type: "dockerfile", dockerfilePath: "Dockerfile", ...over });

	it("is optional, takes env-style names and secret names", () => {
		expect(build({}).success).toBe(true);
		expect(build({ argSecrets: [{ name: "NPM_TOKEN", secretName: "npm.token" }] }).success).toBe(
			true,
		);
		expect(build({ argSecrets: [{ name: "1BAD", secretName: "x" }] }).success).toBe(false);
		expect(build({ argSecrets: [{ name: "OK", secretName: "bad name!" }] }).success).toBe(false);
	});

	it("keeps names unique, including against plain args", () => {
		const dup = build({
			argSecrets: [
				{ name: "A", secretName: "s1" },
				{ name: "A", secretName: "s2" },
			],
		});
		expect(dup.success).toBe(false);
		const clash = build({ args: { A: "1" }, argSecrets: [{ name: "A", secretName: "s1" }] });
		expect(clash.success).toBe(false);
	});

	it("allows at most 32", () => {
		const many = Array.from({ length: 33 }, (_, i) => ({ name: `A${i}`, secretName: `s${i}` }));
		expect(build({ argSecrets: many }).success).toBe(false);
		expect(build({ argSecrets: many.slice(0, 32) }).success).toBe(true);
	});
});

describe("policy", () => {
	it("refuses extra networks unless the organization allows them", () => {
		const s = spec({ extraNetworks: ["shared-db"] });
		expect(codes(s)).toContain("EXTRA_NETWORKS_DENIED");
		expect(codes(s, { allowExtraNetworks: true })).not.toContain("EXTRA_NETWORKS_DENIED");
	});

	it("refuses platform and engine networks whatever the flag says", () => {
		for (const bad of [
			"wcws-edge",
			"wcws-acme-shop-prod-ab12cd",
			"Wcws-x",
			"host",
			"bridge",
			"none",
		]) {
			expect(isReservedNetworkName(bad), bad).toBe(true);
			expect(codes(spec({ extraNetworks: [bad] }), { allowExtraNetworks: true }), bad).toContain(
				"EXTRA_NETWORK_RESERVED",
			);
		}
		expect(isReservedNetworkName("shared-db")).toBe(false);
	});

	it("refuses root under the restricted profile through user or group, never through a new field", () => {
		for (const user of ["0", "0:1000", "1000:0"]) {
			expect(codes(spec({ user })), user).toContain("USER_ROOT_DENIED");
		}
		expect(codes(spec({ user: "1000:1000" }))).not.toContain("USER_ROOT_DENIED");
		// A bare uid takes the group of the security section.
		expect(effectiveRunAs(spec({ user: "1000" }))).toEqual({ uid: 1000, gid: 10001 });
		expect(effectiveRunAs(spec())).toEqual({ uid: 10001, gid: 10001 });
	});

	it("allows root only under the baseline profile, which has its own gate", () => {
		const s = spec({ user: "0", security: { profile: "baseline" } });
		expect(codes(s, { allowBaselineProfile: true })).not.toContain("USER_ROOT_DENIED");
		expect(codes(s)).toContain("PROFILE_BASELINE_DENIED");
	});

	it("a node re-checks the flag it was sent and can only narrow it", () => {
		const base = {
			workloadId: "w",
			revisionId: "r",
			orgSlug: "o",
			projectSlug: "p",
			environmentSlug: "e",
			name: "web",
			image: "nginx:1.27.2",
			spec: { ports: [{ container: 80 }], extraNetworks: ["shared-db"] },
		};
		const off = DesiredWorkloadSchema.parse(base);
		expect(hasErrors(evaluateDesiredWorkload(off))).toBe(true);
		const on = DesiredWorkloadSchema.parse({ ...base, allowExtraNetworks: true });
		expect(hasErrors(evaluateDesiredWorkload(on))).toBe(false);
		expect(hasErrors(evaluateDesiredWorkload(on, { allowExtraNetworks: false }))).toBe(true);
	});

	it("refuses Docker-only fields on Kubernetes", () => {
		const v = kubernetesUnsupportedViolations(
			spec({
				ulimits: [{ name: "nofile", soft: 1, hard: 2 }],
				extraNetworks: ["a"],
				restartPolicy: "no",
			}),
		).map((x) => x.code);
		expect(v).toEqual([
			"K8S_ULIMITS_UNSUPPORTED",
			"K8S_EXTRA_NETWORKS_UNSUPPORTED",
			"K8S_RESTART_POLICY_UNSUPPORTED",
		]);
		expect(kubernetesUnsupportedViolations(spec({ restartPolicy: "always" }))).toEqual([]);
		expect(kubernetesUnsupportedViolations(spec())).toEqual([]);
	});
});
