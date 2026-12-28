import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkloadRegistry } from "../src/registry";
import { ref } from "./helpers/fixtures";

let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wcws-agent-registry-"));
	file = join(dir, "workloads.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("WorkloadRegistry", () => {
	it("persists adds and removes with owner-only permissions and reloads them", async () => {
		const registry = new WorkloadRegistry(file);
		registry.add(ref("web"));
		registry.add(ref("api"));
		registry.add(ref("web")); // unchanged: no rewrite needed
		registry.remove("wl_api");
		await registry.flush();

		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
			version: 1,
			workloads: [ref("web")],
		});

		const reloaded = new WorkloadRegistry(file);
		await reloaded.load();
		expect(reloaded.list()).toEqual([ref("web")]);
	});

	it("starts empty when the file is missing", async () => {
		const registry = new WorkloadRegistry(file);
		await registry.load();
		expect(registry.list()).toEqual([]);
	});

	it("ignores a corrupt or hand-edited file instead of crashing", async () => {
		await writeFile(
			file,
			JSON.stringify({ version: 1, workloads: [{ workloadId: "x", name: "NOT A SLUG" }] }),
		);
		const registry = new WorkloadRegistry(file);
		await registry.load();
		expect(registry.list()).toEqual([]);
		await writeFile(file, "{not json");
		await registry.load();
		expect(registry.list()).toEqual([]);
	});

	it("updates a workload whose identity changed", async () => {
		const registry = new WorkloadRegistry(null);
		registry.add(ref("web"));
		registry.add({ ...ref("web"), environmentSlug: "staging" });
		expect(registry.list()).toEqual([{ ...ref("web"), environmentSlug: "staging" }]);
	});
});
