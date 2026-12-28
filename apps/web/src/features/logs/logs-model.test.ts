import { describe, expect, it } from "vitest";
import type { ServiceItem } from "@/features/services/service-groups";
import { defaultServiceId, filterPickerServices, groupForPicker, logsNotice } from "./logs-model";

function svc(over: Partial<ServiceItem> & Pick<ServiceItem, "id" | "name">): ServiceItem {
	return {
		kind: "app",
		engine: null,
		environmentId: "env_a",
		environmentName: "Production",
		environmentSlug: "production",
		projectId: "prj_a",
		projectName: "Shop",
		projectSlug: "shop",
		nodeId: "nod_1",
		desiredState: "running",
		lastDeployment: "succeeded",
		imageUpdate: null,
		imageScan: {
			state: "unscanned",
			image: null,
			scannedAt: null,
			dbUpdatedAt: null,
			counts: null,
			fixable: null,
			stale: false,
			message: null,
		},
		replicas: 1,
		exposure: "internal",
		source: { type: "image", image: "acme/app:1" },
		domains: [],
		createdAt: "2026-03-01T00:00:00.000Z",
		updatedAt: "2026-03-01T00:00:00.000Z",
		...over,
	};
}

describe("groupForPicker", () => {
	it("orders groups by project then environment and puts apps before databases", () => {
		const groups = groupForPicker([
			svc({ id: "1", name: "db", kind: "database", engine: "postgres" }),
			svc({ id: "2", name: "zeta" }),
			svc({ id: "3", name: "alpha" }),
			svc({ id: "4", name: "wiki", projectId: "prj_b", projectName: "Blog" }),
			svc({ id: "5", name: "stage", environmentId: "env_b", environmentName: "Staging" }),
		]);
		expect(groups.map((g) => g.label)).toEqual([
			"Blog / Production",
			"Shop / Production",
			"Shop / Staging",
		]);
		expect(groups[1]?.services.map((s) => s.name)).toEqual(["alpha", "zeta", "db"]);
	});
});

describe("filterPickerServices", () => {
	const items = [
		svc({ id: "1", name: "api" }),
		svc({ id: "2", name: "api", environmentId: "env_b", environmentName: "Staging" }),
		svc({ id: "3", name: "cache", kind: "database", engine: "redis" }),
	];

	it("keeps everything for an empty query", () => {
		expect(filterPickerServices(items, "  ")).toHaveLength(3);
	});

	it("needs every word to match one of project, environment, name, kind and engine", () => {
		expect(filterPickerServices(items, "api staging").map((s) => s.id)).toEqual(["2"]);
		expect(filterPickerServices(items, "redis").map((s) => s.id)).toEqual(["3"]);
		expect(filterPickerServices(items, "database shop").map((s) => s.id)).toEqual(["3"]);
		expect(filterPickerServices(items, "nothing like this")).toEqual([]);
	});
});

describe("defaultServiceId", () => {
	it("is null without services", () => {
		expect(defaultServiceId([])).toBeNull();
	});

	it("prefers the first running service over earlier ones that are not", () => {
		const items = [
			svc({ id: "stopped", name: "aaa", desiredState: "stopped" }),
			svc({ id: "running", name: "bbb" }),
		];
		expect(defaultServiceId(items)).toBe("running");
	});

	it("falls back to the first service when none is running", () => {
		const items = [
			svc({ id: "b", name: "bbb", lastDeployment: null }),
			svc({ id: "a", name: "aaa", lastDeployment: null }),
		];
		expect(defaultServiceId(items)).toBe("a");
	});
});

describe("logsNotice", () => {
	it("says nothing about a running service", () => {
		expect(logsNotice(svc({ id: "1", name: "api" }))).toBeNull();
	});

	it("explains each way a service can be not running, and only a never-deployed one has nothing to stream", () => {
		const notice = (over: Partial<ServiceItem>) =>
			logsNotice(svc({ id: "1", name: "api", ...over }));
		expect(notice({ desiredState: "stopped" })).toMatchObject({
			text: "api is stopped. Showing the history the server still keeps, if there is any.",
			streams: true,
		});
		expect(notice({ lastDeployment: "failed" })?.text).toMatch(/latest deployment of api failed/);
		expect(notice({ lastDeployment: "building" })).toMatchObject({ streams: true });
		expect(notice({ lastDeployment: null })).toMatchObject({
			text: "api has never been deployed, so there is no output yet.",
			streams: false,
		});
	});
});
