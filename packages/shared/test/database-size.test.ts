import { describe, expect, it } from "vitest";
import { DATABASE_ENGINES, DATABASE_MIN_MEMORY_MIB, databaseMemoryMiB } from "../src/index";

describe("databaseMemoryMiB", () => {
	it("raises MySQL and MongoDB to 1 GiB when the preset is smaller", () => {
		expect(databaseMemoryMiB("mysql", 512)).toBe(1024);
		expect(databaseMemoryMiB("mongo", 512)).toBe(1024);
	});

	it("keeps the preset for the engines that are comfortable at 512 MiB", () => {
		for (const engine of ["postgres", "mariadb", "redis"] as const) {
			expect(databaseMemoryMiB(engine, 512)).toBe(512);
		}
	});

	it("never lowers a larger preset", () => {
		for (const engine of DATABASE_ENGINES) {
			expect(databaseMemoryMiB(engine, 4096)).toBe(4096);
			expect(databaseMemoryMiB(engine, 1024)).toBeGreaterThanOrEqual(1024);
		}
	});

	it("only names engines that exist", () => {
		for (const engine of Object.keys(DATABASE_MIN_MEMORY_MIB)) {
			expect(DATABASE_ENGINES as readonly string[]).toContain(engine);
		}
	});
});
