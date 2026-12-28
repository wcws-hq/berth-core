import { describe, expect, it } from "vitest";
import {
	type AuditEntry,
	EMPTY_FORM,
	ENFORCE_CONFIRMATION,
	formFromProvider,
	linkedLabel,
	needsSecretAgain,
	parseDomains,
	parseScopes,
	type SsoFormValues,
	type SsoProviderDto,
	ssoHints,
	toCreateInput,
	toUpdateInput,
	validateSsoForm,
} from "./sso-admin-model";

const valid: SsoFormValues = {
	...EMPTY_FORM,
	name: "Halloran SSO",
	issuer: "https://login.halloran.supply/realms/ops",
	clientId: "wcws",
	clientSecret: "s3cret",
	allowedDomains: "halloran.supply\n@Contractors.example",
};

const provider: SsoProviderDto = {
	id: "sso_1",
	name: "Halloran SSO",
	issuer: "https://login.halloran.supply/realms/ops",
	clientId: "wcws",
	hasSecret: true,
	tokenHost: "login.halloran.supply",
	scopes: ["openid", "email", "profile"],
	allowedDomains: ["halloran.supply"],
	defaultRole: "viewer",
	groupsClaim: "groups",
	roleMappings: [{ group: "ops", role: "admin" }],
	enabled: true,
	identityCount: 3,
	lastTest: null,
	createdAt: "2030-01-01T00:00:00.000Z",
	updatedAt: "2030-01-01T00:00:00.000Z",
};

const opts = { creating: true, secretRequired: false };

describe("parsing lists", () => {
	it("splits scopes and domains on spaces, commas and lines, dropping repeats and a leading @", () => {
		expect(parseScopes("openid, email\nemail profile")).toEqual(["openid", "email", "profile"]);
		expect(parseDomains("Halloran.supply\n@contractors.example, halloran.supply")).toEqual([
			"halloran.supply",
			"contractors.example",
		]);
	});
});

describe("validateSsoForm", () => {
	it("accepts a complete form", () => {
		expect(validateSsoForm(valid, opts)).toEqual({});
	});

	it("asks for every missing piece in plain words", () => {
		const errors = validateSsoForm(EMPTY_FORM, opts);
		expect(Object.keys(errors).sort()).toEqual(
			["allowedDomains", "clientId", "clientSecret", "issuer", "name"].sort(),
		);
		expect(errors.allowedDomains).toBe("Add at least one email domain that may sign in.");
	});

	it("refuses an issuer with credentials, a query, or another scheme", () => {
		for (const issuer of [
			"ftp://x.example",
			"https://u:p@x.example",
			"https://x.example/?a=1",
			"nope",
		]) {
			expect(validateSsoForm({ ...valid, issuer }, opts).issuer).toBeTruthy();
		}
	});

	it("refuses owner as the default role and in a mapping, and incomplete mappings", () => {
		expect(validateSsoForm({ ...valid, defaultRole: "owner" }, opts).defaultRole).toContain(
			"below owner",
		);
		const mapping = { rid: "m1", group: "root", role: "owner" };
		expect(validateSsoForm({ ...valid, mappings: [mapping] }, opts).mappings).toBe(
			"A group cannot map to owner.",
		);
		expect(
			validateSsoForm({ ...valid, mappings: [{ ...mapping, group: " " }] }, opts).mappings,
		).toContain("Fill in both");
	});

	it("rejects a domain that is not one", () => {
		expect(
			validateSsoForm({ ...valid, allowedDomains: "localhost" }, opts).allowedDomains,
		).toContain('"localhost"');
	});

	it("needs the secret again only when the issuer or client id changed on an existing provider", () => {
		const edit = formFromProvider(provider, () => "m1");
		expect(edit.clientSecret).toBe("");
		expect(needsSecretAgain(provider, edit)).toBe(false);
		expect(validateSsoForm(edit, { creating: false, secretRequired: false })).toEqual({});
		const moved = { ...edit, issuer: "https://other.example" };
		expect(needsSecretAgain(provider, moved)).toBe(true);
		expect(
			validateSsoForm(moved, { creating: false, secretRequired: true }).clientSecret,
		).toContain("again");
	});
});

describe("payloads", () => {
	it("builds the create input with normalised lists", () => {
		expect(toCreateInput(valid)).toMatchObject({
			scopes: ["openid", "email", "profile"],
			allowedDomains: ["halloran.supply", "contractors.example"],
			defaultRole: "viewer",
			roleMappings: [],
			clientSecret: "s3cret",
		});
	});

	it("sends only what changed on update, and the secret only when typed", () => {
		const form = formFromProvider(provider, () => "m1");
		expect(toUpdateInput(provider, form)).toEqual({ id: "sso_1" });
		expect(toUpdateInput(provider, { ...form, enabled: false, defaultRole: "developer" })).toEqual({
			id: "sso_1",
			enabled: false,
			defaultRole: "developer",
		});
		expect(toUpdateInput(provider, { ...form, clientSecret: "new" })).toEqual({
			id: "sso_1",
			clientSecret: "new",
		});
	});
});

describe("enforcement wording", () => {
	it("says owners keep password access as the break-glass route", () => {
		expect(ENFORCE_CONFIRMATION.body.join(" ")).toMatch(/Owners keep password and passkey access/);
		expect(ENFORCE_CONFIRMATION.body.join(" ")).toMatch(/break-glass/);
	});
});

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
	id: "a1",
	seq: 1,
	ts: "2030-01-02T10:00:00.000Z",
	action: "auth.login",
	actorType: "user",
	actorId: "usr_1",
	actorLabel: "ada@halloran.supply",
	resourceType: "user",
	resourceId: "usr_1",
	resourceName: null,
	metadata: { method: "sso", providerId: "sso_1" },
	ip: null,
	requestId: null,
	hash: "h",
	...over,
});

describe("ssoHints", () => {
	it("keeps single sign-on entries only, newest first, with the provider's name", () => {
		const hints = ssoHints(
			[
				entry({ id: "old" }),
				entry({ id: "password", metadata: { method: "password" } }),
				entry({
					id: "fail",
					ts: "2030-01-03T10:00:00.000Z",
					action: "auth.login_failed",
					actorLabel: null,
					metadata: { method: "sso", providerId: "sso_1", reason: "domain" },
				}),
			],
			[provider],
		);
		expect(hints.map((h) => h.id)).toEqual(["fail", "old"]);
		expect(hints[0]).toMatchObject({ ok: false });
		expect(hints[0]?.text).toContain("Sign-in through Halloran SSO failed.");
		expect(hints[0]?.text).toContain("not on the list of domains");
		expect(hints[1]?.text).toBe("ada@halloran.supply signed in through Halloran SSO.");
	});

	it("names a removed provider instead of its id", () => {
		const [hint] = ssoHints([entry({ metadata: { method: "sso", providerId: "sso_gone" } })], []);
		expect(hint?.text).toContain("a removed provider");
		expect(hint?.text).not.toContain("sso_gone");
	});
});

describe("linkedLabel", () => {
	it("tells linked from unlinked", () => {
		expect(linkedLabel({ linked: true, email: "ada@halloran.supply" })).toBe(
			"Linked as ada@halloran.supply",
		);
		expect(linkedLabel({ linked: false, email: null })).toBe("Not linked");
	});
});
