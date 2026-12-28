import { LABELS } from "@wcws/runtime";
import { normalizeImageReference } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { DOCKER_LABELS } from "../src/constants";
import { buildContainerOptions, ScalingLabelSchema } from "../src/container-spec";
import { Engine } from "../src/engine";
import {
	assertClaimsUnshared,
	assertNoReservedLabels,
	parseRoutingLabel,
	RESERVED_LABEL_KEYS,
} from "../src/labels";
import { sleepTargetsOf, workloadRoutingOf } from "../src/scale";
import { desiredWorkload } from "./fixtures";

const REDIRECT = {
	origin: 0,
	fromHost: "app.victim.example",
	fromPath: "/",
	toUrl: "https://evil.example/",
	permanent: true,
	preservePath: true,
	secure: true,
};
const routing = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		domains: [{ host: "a.example.com", port: 80, path: "/", https: false }],
		...over,
	});

/** What the engine does at create: the image's labels overlaid with the ones the runtime sets. */
const withImageLabels = (image: Record<string, string>, labels: Record<string, string> = {}) => ({
	...image,
	...labels,
});

describe("the routing label is parsed strictly", () => {
	it("accepts what the runtime writes", () => {
		const internal = buildContainerOptions(
			desiredWorkload({ spec: { domains: [{ host: "a.example.com", port: 80, https: false }] } }),
			0,
		);
		const parsed = parseRoutingLabel(internal.Labels?.[DOCKER_LABELS.routing]);
		expect(parsed?.domains).toEqual([{ host: "a.example.com", port: 80, path: "/", https: false }]);
	});

	it("refuses a port that is not an integer, such as one that smuggles an address", () => {
		for (const port of ["80@169.254.169.254:80", "80", 0, 70000, 80.5, null]) {
			const bad = routing({ domains: [{ host: "a.example.com", port, path: "/", https: false }] });
			expect(parseRoutingLabel(bad), String(port)).toBeUndefined();
		}
	});

	it("refuses a host or path that does not pass the control plane's validators", () => {
		for (const domain of [
			{ host: "bad host", port: 80, path: "/" },
			{ host: "a.example.com", port: 80, path: "/x`) || Host(`evil" },
			{ host: "a.example.com/evil", port: 80, path: "/" },
		]) {
			expect(parseRoutingLabel(routing({ domains: [domain] }))).toBeUndefined();
		}
	});

	it("refuses unknown keys anywhere", () => {
		expect(parseRoutingLabel(routing({ extra: true }))).toBeUndefined();
		expect(
			parseRoutingLabel(
				routing({
					domains: [{ host: "a.example.com", port: 80, path: "/", https: false, rule: "x" }],
				}),
			),
		).toBeUndefined();
		expect(
			parseRoutingLabel(routing({ redirects: [{ ...REDIRECT, middleware: "x" }] })),
		).toBeUndefined();
	});

	it("refuses a redirect target that is not a plain http(s) URL, and bad basic auth", () => {
		expect(
			parseRoutingLabel(routing({ redirects: [{ ...REDIRECT, toUrl: "javascript:alert(1)" }] })),
		).toBeUndefined();
		expect(
			parseRoutingLabel(routing({ basicAuth: { users: [{ username: "a", hash: "plain" }] } })),
		).toBeUndefined();
	});

	it("treats absent, empty and non-JSON labels as no routing", () => {
		for (const raw of [undefined, "", "not json", "[]", "null", "{}"]) {
			expect(parseRoutingLabel(raw), String(raw)).toBeUndefined();
		}
	});

	it("refuses a scaling label with unknown keys", () => {
		expect(
			ScalingLabelSchema.safeParse({ sleep: { wakeReplicas: 1, wakeTimeoutSec: 5 } }).success,
		).toBe(true);
		expect(ScalingLabelSchema.safeParse({ extra: 1 }).success).toBe(false);
		expect(
			ScalingLabelSchema.safeParse({ sleep: { wakeReplicas: 1, wakeTimeoutSec: 5, x: 1 } }).success,
		).toBe(false);
	});
});

describe("an image label cannot survive on a container the runtime creates", () => {
	const imageLabels = {
		[DOCKER_LABELS.routing]: routing({ redirects: [REDIRECT] }),
		[DOCKER_LABELS.scaling]: JSON.stringify({ sleep: { wakeReplicas: 1, wakeTimeoutSec: 5 } }),
		[DOCKER_LABELS.jobId]: "job_victim",
		[DOCKER_LABELS.jobPhase]: "import",
		[DOCKER_LABELS.acme]: "true",
		"wcws.io/volume": "stolen",
	};

	it("sets every reserved label explicitly, empty when the feature is off", () => {
		const internal = desiredWorkload({ spec: { exposure: "internal" } });
		const merged = withImageLabels(imageLabels, buildContainerOptions(internal, 0).Labels);
		for (const key of RESERVED_LABEL_KEYS) {
			expect(merged[key], key).not.toContain("victim");
		}
		expect(merged[DOCKER_LABELS.routing]).toBe("");
		expect(merged[DOCKER_LABELS.scaling]).toBe("");
		expect(merged[DOCKER_LABELS.jobId]).toBe("");
		expect(merged[DOCKER_LABELS.acme]).toBe("");
	});

	it("so the node never reads routing, a redirect or a sleep target out of an image's label", () => {
		const internal = desiredWorkload({ spec: { exposure: "internal" } });
		const created = buildContainerOptions(internal, 0).Labels ?? {};
		const info = {
			Id: "c1",
			Names: ["/c1"],
			State: "running",
			Created: 1,
			Labels: withImageLabels(imageLabels, created),
		} as unknown as Docker.ContainerInfo;
		expect(workloadRoutingOf([info])).toBeUndefined();
		expect(sleepTargetsOf([info])).toEqual([]);
		expect(info.Labels[LABELS.workloadId]).toBe(internal.workloadId);
	});

	it("shows the image's routing label as it would have been trusted before: valid in shape, so only the empty label stops it", () => {
		const hostile = {
			Id: "c1",
			Names: ["/c1"],
			State: "running",
			Created: 1,
			Labels: { ...imageLabels },
		} as unknown as Docker.ContainerInfo;
		// Valid in shape, which is why the runtime must always overwrite the key.
		expect(workloadRoutingOf([hostile])?.redirects?.[0]?.fromHost).toBe("app.victim.example");
	});
});

describe("images that carry reserved labels are refused at deploy time", () => {
	it("names the keys, never the values, and says what to do", () => {
		expect(() =>
			assertNoReservedLabels("evil/app:1", { [DOCKER_LABELS.routing]: "SECRET-VALUE", ok: "x" }),
		).toThrow(/wcws\.io\/routing/);
		try {
			assertNoReservedLabels("evil/app:1", { [DOCKER_LABELS.routing]: "SECRET-VALUE" });
		} catch (e) {
			const err = e as { code: string; message: string };
			expect(err.code).toBe("POLICY_VIOLATION");
			expect(err.message).not.toContain("SECRET-VALUE");
			expect(err.message).toMatch(/LABEL/);
		}
	});

	it("lets the labels Berth itself puts on images it builds through", () => {
		expect(() =>
			assertNoReservedLabels("localhost/wcws-local/x:1", {
				"wcws.io/managed": "true",
				"wcws.io/build-id": "b1",
				"wcws.io/source-repo": "github.com/a/b",
				maintainer: "me",
			}),
		).not.toThrow();
	});

	it("is enforced by the engine from the image's inspect data", async () => {
		const docker = {
			getImage: () => ({
				inspect: async () => ({ Config: { Labels: { [DOCKER_LABELS.scaling]: "{}" } } }),
			}),
		} as unknown as Docker;
		await expect(
			new Engine(docker, "10.201.0.0/16").assertImageLabels("evil/app:1"),
		).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
		const clean = {
			getImage: () => ({ inspect: async () => ({ Config: { Labels: { a: "b" } } }) }),
		} as unknown as Docker;
		await expect(
			new Engine(clean, "10.201.0.0/16").assertImageLabels("fine/app:1"),
		).resolves.toBeUndefined();
	});
});

describe("a restored routing may not take over another workload's route", () => {
	const mine = parseRoutingLabel(routing());
	const other = (domains: unknown[], redirects: unknown[] = []) =>
		parseRoutingLabel(routing({ domains, redirects }));

	it("refuses a host and path another workload on the node serves", () => {
		const theirs = other([{ host: "a.example.com", port: 80, path: "/", https: false }]);
		if (!mine || !theirs) throw new Error("fixtures");
		expect(() => assertClaimsUnshared(mine, [{ workloadId: "w2", routing: theirs }])).toThrow(
			/already uses/,
		);
	});

	it("refuses a redirect source another workload redirects or serves", () => {
		const theirs = other(
			[{ host: "z.example.com", port: 80, path: "/", https: false }],
			[{ ...REDIRECT, fromHost: "a.example.com" }],
		);
		if (!mine || !theirs) throw new Error("fixtures");
		expect(() => assertClaimsUnshared(mine, [{ workloadId: "w2", routing: theirs }])).toThrow();
	});

	it("allows another path on the same host and unrelated hosts", () => {
		const split = other([{ host: "a.example.com", port: 80, path: "/api", https: false }]);
		const unrelated = other([{ host: "b.example.com", port: 80, path: "/", https: false }]);
		if (!mine || !split || !unrelated) throw new Error("fixtures");
		expect(() =>
			assertClaimsUnshared(mine, [
				{ workloadId: "w2", routing: split },
				{ workloadId: "w3", routing: unrelated },
			]),
		).not.toThrow();
	});
});

describe("tag-less image references", () => {
	it("pulls with an explicit tag, never every tag of a repository", async () => {
		const requested: string[] = [];
		const docker = {
			createImage: async (_opts: unknown, params: { fromImage: string }) => {
				requested.push(params.fromImage);
				return { on() {} } as unknown;
			},
			modem: { followProgress: (_s: unknown, done: (e: Error | null) => void) => done(null) },
		} as unknown as Docker;
		const engine = new Engine(docker, "10.201.0.0/16");
		await engine.pullImage("node");
		await engine.pullImage("registry:5000/team/app");
		await engine.pullImage("nginx:1.27.2");
		await engine.pullImage(`nginx@sha256:${"a".repeat(64)}`);
		expect(requested).toEqual([
			"node:latest",
			"registry:5000/team/app:latest",
			"nginx:1.27.2",
			`nginx@sha256:${"a".repeat(64)}`,
		]);
	});

	it("normalises only references without a tag or digest", () => {
		expect(normalizeImageReference("node")).toBe("node:latest");
		expect(normalizeImageReference("ghcr.io/a/b")).toBe("ghcr.io/a/b:latest");
		expect(normalizeImageReference("localhost:5000/a")).toBe("localhost:5000/a:latest");
		expect(normalizeImageReference("a/b:3")).toBe("a/b:3");
		expect(normalizeImageReference("a/b@sha256:abc")).toBe("a/b@sha256:abc");
	});
});
