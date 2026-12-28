import { describe, expect, it } from "vitest";
import {
	isLocalRegistryHost,
	localHostHint,
	registryPatch,
	validateRegistryForm,
} from "./registry-model";

const valid = { name: "Local", host: "localhost:5001", username: "ci", password: "s3cret" };

describe("validateRegistryForm", () => {
	it("accepts a complete form", () => {
		expect(validateRegistryForm(valid, "create")).toEqual({});
	});

	it("rejects a scheme or a path in the host", () => {
		expect(validateRegistryForm({ ...valid, host: "https://ghcr.io" }, "create").host).toMatch(
			/scheme/,
		);
		expect(validateRegistryForm({ ...valid, host: "ghcr.io/acme" }, "create").host).toMatch(/path/);
	});

	it("requires a password on create but not on edit", () => {
		expect(validateRegistryForm({ ...valid, password: "" }, "create").password).toBeDefined();
		expect(validateRegistryForm({ ...valid, password: "" }, "edit").password).toBeUndefined();
	});

	it("flags missing name and username", () => {
		const errors = validateRegistryForm({ ...valid, name: " ", username: "" }, "create");
		expect(Object.keys(errors).sort()).toEqual(["name", "username"]);
	});
});

describe("local registry hints", () => {
	it.each([
		["localhost:5001", true],
		["127.0.0.1:5001", true],
		["registry.localhost", true],
		["ghcr.io", false],
		["registry-1.docker.io", false],
	])("isLocalRegistryHost(%s) is %s", (host, expected) => {
		expect(isLocalRegistryHost(host)).toBe(expected);
	});

	it("ties the hint to the org policy", () => {
		expect(localHostHint("localhost:5001", false)).toBe("blocked");
		expect(localHostHint("localhost:5001", true)).toBe("allowed");
		expect(localHostHint("localhost:5001", undefined)).toBe("unknown");
		expect(localHostHint("ghcr.io", false)).toBe("none");
	});
});

describe("registryPatch", () => {
	const current = { name: "Local", host: "localhost:5001", username: "ci" };

	it("sends nothing when nothing changed", () => {
		expect(registryPatch(current, { ...valid, password: "" })).toEqual({});
	});

	it("sends only changed fields and a password when typed", () => {
		expect(
			registryPatch(current, { ...valid, host: "Registry.Local:5001", password: "new" }),
		).toEqual({ host: "registry.local:5001", password: "new" });
	});
});
