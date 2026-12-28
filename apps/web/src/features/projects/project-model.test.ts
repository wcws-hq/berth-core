import { describe, expect, it } from "vitest";
import { filterProjects, type ProjectLike, projectStats, sortByActivity } from "./project-model";

const p = (id: string, name: string, updatedAt: string, description = ""): ProjectLike => ({
	id,
	name,
	slug: name.toLowerCase().replace(/\s+/g, "-"),
	description,
	updatedAt,
});

const projects = [
	p("prj_a", "Storefront", "2026-11-01T00:00:00Z", "Customer web shop and API"),
	p("prj_b", "Warehouse sync", "2026-11-10T00:00:00Z"),
	p("prj_c", "Internal tools", "2026-10-01T00:00:00Z"),
];

describe("projectStats", () => {
	const services = [
		{ projectId: "prj_a", environmentId: "env_1", updatedAt: "2026-11-12T00:00:00Z" },
		{ projectId: "prj_a", environmentId: "env_2", updatedAt: "2026-11-02T00:00:00Z" },
		{ projectId: "prj_b", environmentId: "env_3", updatedAt: "2026-11-05T00:00:00Z" },
		{ projectId: "prj_gone", environmentId: "env_9", updatedAt: "2026-11-13T00:00:00Z" },
	];

	it("counts services per project and ignores unknown projects", () => {
		const stats = projectStats(projects, services);
		expect(stats.get("prj_a")?.services).toBe(2);
		expect(stats.get("prj_b")?.services).toBe(1);
		expect(stats.get("prj_c")?.services).toBe(0);
		expect(stats.has("prj_gone")).toBe(false);
	});

	it("takes the newest of the project and its services as last activity", () => {
		const stats = projectStats(projects, services);
		expect(stats.get("prj_a")?.lastActivity).toBe("2026-11-12T00:00:00Z");
		// the project itself was touched after its only service
		expect(stats.get("prj_b")?.lastActivity).toBe("2026-11-10T00:00:00Z");
		expect(stats.get("prj_c")?.lastActivity).toBe("2026-10-01T00:00:00Z");
	});
});

describe("filterProjects", () => {
	it("matches name, slug and description case-insensitively", () => {
		expect(filterProjects(projects, "WAREHOUSE").map((x) => x.id)).toEqual(["prj_b"]);
		expect(filterProjects(projects, "web shop").map((x) => x.id)).toEqual(["prj_a"]);
		expect(filterProjects(projects, "internal-tools").map((x) => x.id)).toEqual(["prj_c"]);
	});
	it("returns everything for a blank query and nothing for no match", () => {
		expect(filterProjects(projects, "  ")).toHaveLength(3);
		expect(filterProjects(projects, "zzz")).toEqual([]);
	});
});

describe("sortByActivity", () => {
	it("orders by last activity, newest first, without mutating the input", () => {
		const stats = projectStats(projects, [
			{ projectId: "prj_a", environmentId: "e", updatedAt: "2026-11-12T00:00:00Z" },
		]);
		const sorted = sortByActivity(projects, stats);
		expect(sorted.map((x) => x.id)).toEqual(["prj_a", "prj_b", "prj_c"]);
		expect(projects.map((x) => x.id)).toEqual(["prj_a", "prj_b", "prj_c"]);
	});
});
