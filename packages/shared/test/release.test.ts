import { describe, expect, it } from "vitest";
import {
	agentTargetFor,
	assessRelease,
	checkUpgradePath,
	compareVersions,
	OpSchema,
	ReleaseManifestSchema,
} from "../src";

const sha = "a".repeat(64);
const manifest = (over: Record<string, unknown> = {}) =>
	ReleaseManifestSchema.parse({
		schema: 1,
		product: "wcws-control",
		version: "1.2.0",
		channel: "stable",
		publishedAt: "2026-01-01T00:00:00.000Z",
		minimumFromVersion: "1.0.0",
		notes: "n",
		migrationNotes: "m",
		artifacts: [
			{ kind: "control", name: "berth-control-1.2.0.tar.gz", size: 10, sha256: sha },
			{ kind: "agent", name: "berth-agent-1.2.0-linux-amd64.tar.gz", size: 5, sha256: sha },
		],
		...over,
	});

describe("semantic versions", () => {
	it("orders pre-releases below their release and numerically", () => {
		expect(compareVersions("1.0.0-beta.2", "1.0.0")).toBe(-1);
		expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.2")).toBe(1);
		expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
		expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
	});
});

describe("release assessment", () => {
	it("is up to date for the same or an older manifest, available when newer", () => {
		expect(assessRelease(manifest(), "1.2.0").state).toBe("up-to-date");
		expect(assessRelease(manifest(), "1.3.0").state).toBe("up-to-date");
		expect(assessRelease(manifest(), "1.1.0").state).toBe("available");
		expect(assessRelease(manifest({ critical: true }), "1.1.0").state).toBe("required");
	});
	it("blocks a jump below the minimum upgradable-from version", () => {
		expect(assessRelease(manifest({ minimumFromVersion: "1.1.0" }), "1.0.5").state).toBe("blocked");
	});
	it("rejects duplicate kinds, bad digests and extra keys", () => {
		expect(() =>
			manifest({ artifacts: [manifest().artifacts[0], manifest().artifacts[0]] }),
		).toThrow();
		expect(() =>
			manifest({ artifacts: [{ kind: "control", name: "x", size: 1, sha256: "zz" }] }),
		).toThrow();
		expect(() => manifest({ extra: 1 })).toThrow();
	});
	it("offers the agent package only once the control plane runs that release", () => {
		expect(agentTargetFor(manifest(), "1.2.0")?.version).toBe("1.2.0");
		expect(agentTargetFor(manifest(), "1.1.0")).toBeNull();
	});
});

describe("upgrade path (anti-rollback)", () => {
	it("refuses downgrades unless the host operator allows them", () => {
		expect(checkUpgradePath("1.0.0", "1.1.0", "0.0.0")).toEqual({ ok: false, reason: "downgrade" });
		expect(checkUpgradePath("1.0.0", "1.1.0", "0.0.0", true)).toEqual({ ok: true });
		expect(checkUpgradePath("1.1.0", "1.1.0", "0.0.0")).toEqual({ ok: false, reason: "same" });
		expect(checkUpgradePath("2.0.0", "1.0.0", "1.5.0")).toEqual({ ok: false, reason: "too_old" });
	});
});

describe("agent.update op", () => {
	it("is part of the closed op set and validates its fields", () => {
		const ok = {
			kind: "agent.update",
			version: "1.2.0",
			artifactName: "berth-agent-1.2.0-linux-amd64.tar.gz",
			sizeBytes: 5,
			sha256: sha,
			grantId: "g".repeat(24),
		};
		expect(OpSchema.safeParse(ok).success).toBe(true);
		expect(OpSchema.safeParse({ ...ok, artifactName: "../x" }).success).toBe(false);
		expect(OpSchema.safeParse({ ...ok, sha256: "x" }).success).toBe(false);
	});
});
