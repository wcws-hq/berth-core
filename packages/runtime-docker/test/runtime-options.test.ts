import { describe, expect, it } from "vitest";
import { buildContainerOptions, buildHostConfig, workloadConfigHash } from "../src/container-spec";
import { desiredWorkload } from "./fixtures";

describe("container options for the advanced fields", () => {
	it("keeps what a workload without them always got", () => {
		const options = buildContainerOptions(desiredWorkload(), 0);
		expect(options.User).toBe("10001:10001");
		expect(options.Hostname).toBeUndefined();
		expect(options.HostConfig?.RestartPolicy).toEqual({ Name: "unless-stopped" });
		expect(options.HostConfig?.Ulimits).toBeUndefined();
	});

	it("maps the restart policy", () => {
		for (const name of ["no", "on-failure", "always", "unless-stopped"]) {
			const host = buildHostConfig(desiredWorkload({ spec: { restartPolicy: name } }));
			expect(host.RestartPolicy).toEqual({ Name: name });
		}
	});

	it("maps ulimits to Name, Soft and Hard", () => {
		const host = buildHostConfig(
			desiredWorkload({
				spec: {
					ulimits: [
						{ name: "nofile", soft: 1024, hard: 65536 },
						{ name: "core", soft: 0, hard: 0 },
					],
				},
			}),
		);
		expect(host.Ulimits).toEqual([
			{ Name: "nofile", Soft: 1024, Hard: 65536 },
			{ Name: "core", Soft: 0, Hard: 0 },
		]);
	});

	it("maps user and hostname, taking the group of the security section for a bare uid", () => {
		expect(buildContainerOptions(desiredWorkload({ spec: { user: "1000:2000" } }), 0).User).toBe(
			"1000:2000",
		);
		expect(buildContainerOptions(desiredWorkload({ spec: { user: "1000" } }), 0).User).toBe(
			"1000:10001",
		);
		expect(
			buildContainerOptions(desiredWorkload({ spec: { hostname: "app-1" } }), 0).Hostname,
		).toBe("app-1");
	});

	it("does not put extra networks in the create options, which cannot hold more than one", () => {
		const options = buildContainerOptions(
			desiredWorkload({
				spec: { extraNetworks: ["shared-db"] },
				top: { allowExtraNetworks: true },
			}),
			0,
		);
		expect(options.NetworkingConfig).toBeUndefined();
		expect(options.HostConfig?.NetworkMode).toMatch(/^wcws-/);
	});
});

describe("workloadConfigHash", () => {
	const base = workloadConfigHash(desiredWorkload());

	it("is unchanged by fields at their defaults", () => {
		expect(
			workloadConfigHash(
				desiredWorkload({
					spec: { restartPolicy: "unless-stopped", ulimits: [], extraNetworks: [] },
				}),
			),
		).toBe(base);
	});

	it.each([
		["restart policy", { restartPolicy: "always" }],
		["ulimits", { ulimits: [{ name: "nofile", soft: 1, hard: 2 }] }],
		["user", { user: "1000:1000" }],
		["hostname", { hostname: "app-1" }],
		["extra networks", { extraNetworks: ["shared-db"] }],
	])("changes with %s, so the containers are recreated", (_label, spec) => {
		expect(workloadConfigHash(desiredWorkload({ spec }))).not.toBe(base);
	});

	it("changes with the set of extra networks but not their order", () => {
		const ab = workloadConfigHash(desiredWorkload({ spec: { extraNetworks: ["a", "b"] } }));
		const ba = workloadConfigHash(desiredWorkload({ spec: { extraNetworks: ["b", "a"] } }));
		const a = workloadConfigHash(desiredWorkload({ spec: { extraNetworks: ["a"] } }));
		expect(ab).toBe(ba);
		expect(ab).not.toBe(a);
	});
});
