import { describe, expect, it } from "vitest";
import {
	CLIENT_LABEL,
	type CreateDatabaseValues,
	externalPortError,
	formatMemory,
	maskConnectionString,
	redeployNote,
	suggestName,
	supportsBackups,
	toCreateBody,
	toDeleteBody,
	validateCreateDatabase,
} from "./database-model";

describe("maskConnectionString", () => {
	it("hides the password of each engine's URL form", () => {
		expect(maskConnectionString("postgresql://app:s3cr3tPass@orders-db:5432/orders")).toBe(
			"postgresql://app:\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022@orders-db:5432/orders",
		);
		expect(maskConnectionString("redis://default:hunter2@cache:6379")).toBe(
			"redis://default:\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022@cache:6379",
		);
		expect(maskConnectionString("mongodb://app:pw@mongo:27017/db?authSource=admin")).toBe(
			"mongodb://app:\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022@mongo:27017/db?authSource=admin",
		);
	});

	it("keeps an @ inside the password from leaking the tail", () => {
		expect(maskConnectionString("mysql://root:p@ss@db:3306/app")).toBe(
			"mysql://root:\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022@db:3306/app",
		);
	});

	it("replaces the API's own mask and is idempotent", () => {
		const once = maskConnectionString("postgresql://app:********@orders-db:5432/orders");
		expect(once).toContain("\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022");
		expect(maskConnectionString(once)).toBe(once);
	});

	it("leaves strings without credentials alone", () => {
		expect(maskConnectionString("postgresql://orders-db:5432/orders")).toBe(
			"postgresql://orders-db:5432/orders",
		);
		expect(maskConnectionString("orders-db:5432")).toBe("orders-db:5432");
		expect(maskConnectionString("mysql://root@db/app")).toBe("mysql://root@db/app");
	});
});

const base: CreateDatabaseValues = {
	engine: "postgres",
	version: "16",
	name: "orders-db",
	size: "small",
	environmentId: "env_1",
	nodeId: "nod_1",
	advanced: false,
	databaseName: "",
	username: "",
	volumeGiB: "",
	memoryMiB: "",
};

describe("validateCreateDatabase", () => {
	it("accepts the defaults", () => {
		expect(validateCreateDatabase(base)).toEqual({});
	});

	it("rejects a bad service name and missing target", () => {
		const errors = validateCreateDatabase({
			...base,
			name: "Orders DB",
			environmentId: "",
			nodeId: "",
			version: "",
		});
		expect(Object.keys(errors).sort()).toEqual(["environmentId", "name", "nodeId", "version"]);
	});

	it("checks advanced fields only when the section is open", () => {
		const bad = { ...base, databaseName: "1bad", volumeGiB: "0", memoryMiB: "8" };
		expect(validateCreateDatabase(bad)).toEqual({});
		expect(Object.keys(validateCreateDatabase({ ...bad, advanced: true })).sort()).toEqual([
			"databaseName",
			"memoryMiB",
			"volumeGiB",
		]);
	});
});

describe("toCreateBody", () => {
	it("sends only the preset by default", () => {
		expect(toCreateBody({ ...base, databaseName: "ignored" })).toEqual({
			environmentId: "env_1",
			nodeId: "nod_1",
			engine: "postgres",
			version: "16",
			name: "orders-db",
			size: "small",
		});
	});

	it("adds filled overrides from the advanced section", () => {
		expect(
			toCreateBody({
				...base,
				advanced: true,
				databaseName: "orders",
				volumeGiB: "40",
				memoryMiB: "",
			}),
		).toMatchObject({
			databaseName: "orders",
			volumeGiB: 40,
		});
	});
});

describe("toDeleteBody", () => {
	it("confirms by name only when the volumes are purged", () => {
		expect(toDeleteBody("svc_1", "orders-db", { purgeVolumes: false, force: false })).toEqual({
			id: "svc_1",
			purgeVolumes: false,
			force: false,
		});
		expect(toDeleteBody("svc_1", "orders-db", { purgeVolumes: true, force: true })).toEqual({
			id: "svc_1",
			purgeVolumes: true,
			force: true,
			confirm: "orders-db",
		});
	});
});

describe("small helpers", () => {
	it("formats memory and flags engines without backups", () => {
		expect(formatMemory(512)).toBe("512 MiB");
		expect(formatMemory(4096)).toBe("4 GiB");
		expect(formatMemory(1536)).toBe("1536 MiB");
		expect(supportsBackups("redis")).toBe(false);
		expect(supportsBackups("mongo")).toBe(true);
		expect(suggestName("mysql")).toBe("mysql-main");
	});
});

describe("externalPortError", () => {
	it("accepts whole numbers from 1024 to 65535 and says what is wrong otherwise", () => {
		expect(externalPortError("15432")).toBeNull();
		expect(externalPortError(" 1024 ")).toBeNull();
		expect(externalPortError("65535")).toBeNull();
		expect(externalPortError("")).toBe("Enter a whole number.");
		expect(externalPortError("54.3")).toBe("Enter a whole number.");
		expect(externalPortError("abc")).toBe("Enter a whole number.");
		expect(externalPortError("1023")).toBe("Use a port from 1024 to 65535.");
		expect(externalPortError("65536")).toBe("Use a port from 1024 to 65535.");
	});
});

describe("redeployNote", () => {
	it("tells what happens to the container in each case", () => {
		expect(redeployNote({ state: "not_needed" })).toContain("does not need a restart");
		expect(redeployNote({ state: "queued", deploymentId: "dep_1" })).toContain("restarting");
		const failed = redeployNote({ state: "failed", error: "A deployment is in progress." });
		expect(failed).toContain("A deployment is in progress.");
		expect(failed).toContain("Deploy the database again");
	});
});

describe("CLIENT_LABEL", () => {
	it("names the client each engine's terminal starts", () => {
		expect(CLIENT_LABEL).toEqual({
			postgres: "psql",
			mysql: "mysql",
			mariadb: "mariadb",
			mongo: "mongosh",
			redis: "redis-cli",
		});
	});
});
