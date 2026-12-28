import { describe, expect, it } from "vitest";
import {
	DEFAULT_RELEASE_TIMEOUT_SEC,
	DesiredWorkloadSchema,
	EventSchema,
	kubernetesUnsupportedViolations,
	MAX_RELEASE_ARG_LENGTH,
	MAX_RELEASE_ARGS,
	MAX_RELEASE_TIMEOUT_SEC,
	OpSchema,
	ReleaseResultSchema,
	ServiceSpecSchema,
} from "../src";

const base = {
	source: { type: "image", image: "nginx:1.27.2" },
	nodeId: "nod_1",
};
const parse = (over: Record<string, unknown>) => ServiceSpecSchema.safeParse({ ...base, ...over });
const message = (over: Record<string, unknown>): string => {
	const r = parse(over);
	return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
};

describe("releaseCommand in the service spec", () => {
	it("is optional and a spec without it parses exactly as before", () => {
		const r = parse({});
		expect(r.success).toBe(true);
		if (!r.success) return;
		expect(r.data.releaseCommand).toBeUndefined();
		expect(r.data.releaseTimeoutSec).toBeUndefined();
		expect("releaseCommand" in r.data).toBe(false);
		expect("releaseTimeoutSec" in r.data).toBe(false);
	});

	it("takes an argument list and a time limit", () => {
		const r = parse({ releaseCommand: ["npx", "prisma", "db", "push"], releaseTimeoutSec: 600 });
		expect(r.success).toBe(true);
		if (r.success) {
			expect(r.data.releaseCommand).toEqual(["npx", "prisma", "db", "push"]);
			expect(r.data.releaseTimeoutSec).toBe(600);
		}
		expect(DEFAULT_RELEASE_TIMEOUT_SEC).toBe(300);
	});

	it("allows empty later arguments but not an empty program or an empty list", () => {
		expect(parse({ releaseCommand: ["echo", ""] }).success).toBe(true);
		expect(message({ releaseCommand: [""] })).toMatch(/releaseCommand/);
		expect(message({ releaseCommand: ["", "x"] })).toMatch(/cannot be empty/);
		expect(message({ releaseCommand: [] })).toMatch(/releaseCommand/);
	});

	it("caps the number and the length of arguments", () => {
		const max = Array.from({ length: MAX_RELEASE_ARGS }, () => "a");
		expect(parse({ releaseCommand: max }).success).toBe(true);
		expect(parse({ releaseCommand: [...max, "a"] }).success).toBe(false);
		expect(parse({ releaseCommand: ["a".repeat(MAX_RELEASE_ARG_LENGTH)] }).success).toBe(true);
		expect(parse({ releaseCommand: ["a".repeat(MAX_RELEASE_ARG_LENGTH + 1)] }).success).toBe(false);
	});

	it("keeps the time limit between 1 and 1800 whole seconds", () => {
		expect(parse({ releaseTimeoutSec: MAX_RELEASE_TIMEOUT_SEC }).success).toBe(true);
		expect(parse({ releaseTimeoutSec: 1 }).success).toBe(true);
		for (const bad of [0, -1, MAX_RELEASE_TIMEOUT_SEC + 1, 1.5, "60"]) {
			expect(parse({ releaseTimeoutSec: bad }).success, String(bad)).toBe(false);
		}
	});
});

describe("the workload a node receives", () => {
	const desired = (spec: Record<string, unknown>) =>
		DesiredWorkloadSchema.parse({
			workloadId: "svc_1",
			revisionId: "rev_1",
			orgSlug: "o",
			projectSlug: "p",
			environmentSlug: "e",
			name: "web",
			image: "nginx:1.27.2",
			spec,
		});

	it("never carries the release command, which runs through its own op", () => {
		const w = desired({ releaseCommand: ["npx", "prisma", "db", "push"], releaseTimeoutSec: 60 });
		expect("releaseCommand" in w.spec).toBe(false);
		expect("releaseTimeoutSec" in w.spec).toBe(false);
	});
});

describe("workload.release op", () => {
	const workload = {
		workloadId: "svc_1",
		revisionId: "rev_1",
		orgSlug: "o",
		projectSlug: "p",
		environmentSlug: "e",
		name: "web",
		image: "nginx:1.27.2",
		spec: {},
		secrets: { DATABASE_URL: "postgres://u:p@db/x" },
	};
	const op = (over: Record<string, unknown> = {}) =>
		OpSchema.safeParse({
			kind: "workload.release",
			releaseId: "rel_1",
			workload,
			command: ["npx", "prisma", "db", "push"],
			timeoutSec: 300,
			...over,
		});

	it("parses with the resolved workload, an argument list and a time limit", () => {
		expect(op().success).toBe(true);
	});

	it("refuses an empty command, an empty program and a time limit above the maximum", () => {
		expect(op({ command: [] }).success).toBe(false);
		expect(op({ command: [""] }).success).toBe(false);
		expect(op({ timeoutSec: MAX_RELEASE_TIMEOUT_SEC + 1 }).success).toBe(false);
		expect(op({ timeoutSec: 0 }).success).toBe(false);
		expect(op({ releaseId: "" }).success).toBe(false);
	});

	it("has a result and a log event", () => {
		expect(
			ReleaseResultSchema.safeParse({ exitCode: 1, timedOut: false, durationMs: 5 }).success,
		).toBe(true);
		expect(
			EventSchema.safeParse({
				type: "event",
				event: "release.log",
				releaseId: "rel_1",
				ts: 1,
				line: "Applying migration",
			}).success,
		).toBe(true);
	});
});

describe("release command on Kubernetes", () => {
	const spec = (over: Record<string, unknown> = {}) =>
		ServiceSpecSchema.parse({ ...base, ...over });

	it("is refused with its own code, like the other Docker only fields", () => {
		const v = kubernetesUnsupportedViolations(spec({ releaseCommand: ["true"] }));
		expect(v.map((x) => x.code)).toEqual(["K8S_RELEASE_COMMAND_UNSUPPORTED"]);
		expect(v[0]).toMatchObject({ severity: "error", path: "releaseCommand" });
	});

	it("does not touch a service without one", () => {
		expect(kubernetesUnsupportedViolations(spec())).toEqual([]);
	});
});
