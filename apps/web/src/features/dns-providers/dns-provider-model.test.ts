import { describe, expect, it } from "vitest";
import {
	type DnsProviderDto,
	deleteDescription,
	duplicateKinds,
	emptyValues,
	KIND_SPECS,
	testState,
	toCreateInput,
	usedByLabel,
	validateDnsForm,
} from "./dns-provider-model";

const TOKEN = "cf_abcdefghijklmnop";

describe("credential fields per kind", () => {
	it("asks Cloudflare, DigitalOcean and Hetzner for one write-only token", () => {
		for (const kind of ["cloudflare", "digitalocean", "hetzner"] as const) {
			expect(KIND_SPECS[kind].fields.map((f) => [f.key, f.secret])).toEqual([["apiToken", true]]);
		}
	});

	it("asks Route 53 for a key id, a secret and a region, with only the secret write-only", () => {
		expect(KIND_SPECS.route53.fields.map((f) => [f.key, f.secret])).toEqual([
			["accessKeyId", false],
			["secretAccessKey", true],
			["region", false],
		]);
		expect(emptyValues("route53")).toEqual({
			accessKeyId: "",
			secretAccessKey: "",
			region: "us-east-1",
		});
	});
});

describe("validateDnsForm", () => {
	it("asks for a name and the missing credentials in plain words", () => {
		const errors = validateDnsForm({
			name: " ",
			kind: "cloudflare",
			values: emptyValues("cloudflare"),
			keepCredentials: false,
		});
		expect(errors.name).toBe("Give the provider a name.");
		expect(errors.apiToken).toBe("Enter the api token.");
	});

	it("reports the field the schema rejects", () => {
		const errors = validateDnsForm({
			name: "AWS prod",
			kind: "route53",
			values: { accessKeyId: "not a key", secretAccessKey: "x".repeat(40), region: "us-east-1" },
			keepCredentials: false,
		});
		expect(Object.keys(errors)).toEqual(["accessKeyId"]);
		expect(errors.accessKeyId).toContain("must look like an AWS access key id");
	});

	it("checks only the name when the credentials are kept", () => {
		expect(
			validateDnsForm({
				name: "Renamed",
				kind: "hetzner",
				values: emptyValues("hetzner"),
				keepCredentials: true,
			}),
		).toEqual({});
	});
});

describe("toCreateInput", () => {
	it("trims the credentials and returns the shape the API takes", () => {
		expect(
			toCreateInput({
				name: "Prod",
				kind: "cloudflare",
				values: { apiToken: `  ${TOKEN} ` },
				keepCredentials: false,
			}),
		).toEqual({ name: "Prod", kind: "cloudflare", credentials: { apiToken: TOKEN } });
	});

	it("returns null for credentials the API would refuse", () => {
		expect(
			toCreateInput({
				name: "Prod",
				kind: "cloudflare",
				values: { apiToken: "short" },
				keepCredentials: false,
			}),
		).toBeNull();
	});
});

const provider = (over: Partial<DnsProviderDto> = {}): DnsProviderDto => ({
	id: "dns_1",
	name: "Prod zones",
	kind: "cloudflare",
	usedBy: [],
	lastTest: null,
	createdAt: "2030-01-01T00:00:00.000Z",
	updatedAt: "2030-01-01T00:00:00.000Z",
	...over,
});

describe("test state and usage wording", () => {
	it("tells untested, working and failing credentials apart", () => {
		expect(testState(null).state).toBe("untested");
		const at = "2030-01-02T00:00:00.000Z";
		expect(testState({ at, ok: true, message: "2 zones" })).toMatchObject({
			state: "ok",
			message: "2 zones",
		});
		expect(testState({ at, ok: false, message: "401" })).toMatchObject({
			state: "failed",
			label: "Test failed",
		});
	});

	it("lists the first services and counts the rest", () => {
		expect(usedByLabel([])).toBe("Not used");
		expect(usedByLabel([{ name: "a" }, { name: "b" }])).toBe("a, b");
		expect(
			usedByLabel([{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }, { name: "e" }]),
		).toBe("a, b, c and 2 more");
	});

	it("explains the in-use refusal before the API does", () => {
		const text = deleteDescription(provider({ usedBy: [{ id: "svc_1", name: "shop" }] }));
		expect(text).toContain("still issues certificates for shop");
		expect(text).toContain("refused while a service uses it");
		expect(deleteDescription(provider())).toContain("deleted for good");
	});

	it("flags kinds with more than one provider", () => {
		expect(duplicateKinds([{ kind: "cloudflare" }, { kind: "hetzner" }])).toEqual([]);
		expect(duplicateKinds([{ kind: "cloudflare" }, { kind: "cloudflare" }])).toEqual([
			"cloudflare",
		]);
	});
});
