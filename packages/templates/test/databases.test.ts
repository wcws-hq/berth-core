import { evaluateServiceSpecPolicy, hasErrors, ServiceSpecSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { type BuildDatabaseSpecInput, buildDatabaseSpec, databaseCatalog } from "../src/index";

const engines = Object.keys(databaseCatalog) as Array<keyof typeof databaseCatalog>;
const input = (
	engine: BuildDatabaseSpecInput["engine"],
	version: string,
): BuildDatabaseSpecInput => ({
	engine,
	version,
	nodeId: "nod_1",
	databaseName: "appdb",
	username: "appuser",
	volumeGiB: 5,
	memoryMiB: 768,
});

describe("databaseCatalog", () => {
	it("covers the five engines with pinned selectable versions", () => {
		expect(engines.sort()).toEqual(["mariadb", "mongo", "mysql", "postgres", "redis"]);
		for (const engine of engines) {
			const info = databaseCatalog[engine];
			expect(info.versions.map((v) => v.version)).toContain(info.defaultVersion);
			for (const v of info.versions) expect(v.image).toMatch(/^[a-z]+:\d+\.\d+(\.\d+)?$/);
			expect(info.port).toBeGreaterThan(0);
			expect(info.uid).toBeGreaterThan(0);
		}
		expect(databaseCatalog.postgres.dataPath("17")).toBe("/var/lib/postgresql/data");
		expect(databaseCatalog.postgres.dataPath("18")).toBe("/var/lib/postgresql");
	});
});

describe.each(
	engines.flatMap((e) => databaseCatalog[e].versions.map((v) => [e, v.version] as const)),
)("buildDatabaseSpec %s %s", (engine, version) => {
	const built = buildDatabaseSpec(input(engine, version));
	const info = databaseCatalog[engine];

	it("validates against the service spec with no policy errors", () => {
		const parsed = ServiceSpecSchema.parse(built.spec);
		expect(hasErrors(evaluateServiceSpecPolicy(parsed))).toBe(false);
		expect(evaluateServiceSpecPolicy(parsed)).toEqual([]);
	});

	it("is internal-only with a named data volume at the engine's data path", () => {
		const spec = ServiceSpecSchema.parse(built.spec);
		expect(spec.exposure).toBe("internal");
		expect(spec.domains).toEqual([]);
		expect(spec.ports).toEqual([{ container: info.port, protocol: "tcp" }]);
		expect(spec.volumes).toEqual([{ name: "data", mountPath: info.dataPath(version), sizeGiB: 5 }]);
		expect(spec.strategy.type).toBe("recreate");
		expect(spec.resources.memoryMiB).toBe(768);
		expect(spec.database).toEqual({ engine, version, databaseName: "appdb", username: "appuser" });
	});

	it("runs as the image's own uid and gid", () => {
		const spec = ServiceSpecSchema.parse(built.spec);
		expect(spec.security).toMatchObject({
			runAsUser: info.uid,
			runAsGroup: info.gid,
			profile: "restricted",
		});
	});

	it("keeps passwords in secretEnv refs and has a cmd health check", () => {
		const spec = ServiceSpecSchema.parse(built.spec);
		expect(spec.secretEnv.length).toBeGreaterThan(0);
		expect(built.secretNames).toEqual(spec.secretEnv.map((s) => s.secretName));
		expect(new Set(built.secretNames).size).toBe(built.secretNames.length);
		for (const key of Object.keys(spec.env)) expect(key).not.toMatch(/PASSWORD/);
		expect(JSON.stringify([spec.command, spec.args, spec.health])).not.toMatch(/hunter2/);
		expect(spec.health?.type).toBe("cmd");
	});
});

describe("buildDatabaseSpec validation", () => {
	it("uses the secret prefix when given", () => {
		const { secretNames } = buildDatabaseSpec({ ...input("mysql", "8.4"), secretPrefix: "orders" });
		expect(secretNames).toEqual(["orders-root-password", "orders-password"]);
	});

	it.each([
		["unknown version", { ...input("postgres", "9.6") }, /not available/],
		["bad database name", { ...input("postgres", "17"), databaseName: "bad-name" }, /databaseName/],
		["bad username", { ...input("postgres", "17"), username: "1user" }, /username/],
		["root user on mysql", { ...input("mysql", "8.4"), username: "root" }, /root/],
		["zero volume", { ...input("postgres", "17"), volumeGiB: 0 }, /volumeGiB/],
		["fractional volume", { ...input("postgres", "17"), volumeGiB: 1.5 }, /volumeGiB/],
		["tiny memory", { ...input("postgres", "17"), memoryMiB: 8 }, /memoryMiB/],
	])("rejects %s", (_label, bad, message) => {
		expect(() => buildDatabaseSpec(bad)).toThrow(message);
	});

	it("rejects an unknown engine", () => {
		expect(() =>
			buildDatabaseSpec({ ...input("postgres", "17"), engine: "oracle" as never }),
		).toThrow(/Unknown database engine/);
	});
});
