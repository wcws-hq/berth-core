import { SECRET_NAME_RE } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	basicAuthSecretName,
	configFileSecretName,
	generatePassword,
	markWritten,
	pendingSecretPaths,
	planSecretWrites,
	resolveSecretRefs,
	secretInputIssues,
	secretNamePart,
	secretWriteEntries,
} from "./secret-refs";
import {
	type BasicAuthRow,
	buildSpec,
	type ConfigFileRow,
	defaultSpecForm,
	newRid,
	type SpecForm,
} from "./spec-form";

const user = (over: Partial<BasicAuthRow> = {}): BasicAuthRow => ({
	rid: newRid(),
	username: "ops",
	secretName: "",
	password: "",
	stored: false,
	...over,
});

const file = (over: Partial<ConfigFileRow> = {}): ConfigFileRow => ({
	rid: newRid(),
	name: "app.conf",
	content: "",
	secret: false,
	secretName: "",
	stored: false,
	...over,
});

function form(over: Partial<SpecForm> = {}): SpecForm {
	return { ...defaultSpecForm("nod_dev"), image: "nginx:1.27", ...over };
}

describe("secret names", () => {
	it("upper-cases and collapses everything that is not a letter or digit", () => {
		expect(secretNamePart("storefront-api")).toBe("STOREFRONT_API");
		expect(secretNamePart(" a..b@c ")).toBe("A_B_C");
		expect(secretNamePart("---")).toBe("");
	});

	it("derives BASICAUTH_<SERVICE>_<USER> and CFGFILE_<SERVICE>_<FILE>", () => {
		expect(basicAuthSecretName("storefront-api", "ops.readonly")).toBe(
			"BASICAUTH_STOREFRONT_API_OPS_READONLY",
		);
		expect(configFileSecretName("storefront-api", "nginx.conf")).toBe(
			"CFGFILE_STOREFRONT_API_NGINX_CONF",
		);
	});

	it("always yields a valid secret name, even for odd or very long input", () => {
		for (const name of [
			basicAuthSecretName("", ""),
			basicAuthSecretName("a".repeat(200), "b".repeat(64)),
			configFileSecretName("ünï-cödé", "..."),
		]) {
			expect(SECRET_NAME_RE.test(name)).toBe(true);
		}
	});

	it("keeps derived names unique inside one form", () => {
		const f = resolveSecretRefs(
			form({
				basicAuth: [user({ username: "a.b" }), user({ username: "a_b" })],
				configMounts: [
					{
						rid: newRid(),
						mountPath: "/etc/a",
						files: [file({ secret: true, content: "x" })],
					},
					{
						rid: newRid(),
						mountPath: "/etc/b",
						files: [file({ secret: true, content: "y" })],
					},
				],
			}),
			"web",
		);
		expect(f.basicAuth.map((u) => u.secretName)).toEqual([
			"BASICAUTH_WEB_A_B",
			"BASICAUTH_WEB_A_B_2",
		]);
		const cfg = f.configMounts.flatMap((m) => m.files.map((x) => x.secretName));
		expect(cfg).toEqual(["CFGFILE_WEB_APP_CONF", "CFGFILE_WEB_APP_CONF_2"]);
	});

	it("never renames a secret that is already pinned", () => {
		const f = resolveSecretRefs(
			form({ basicAuth: [user({ secretName: "legacy-password", stored: true })] }),
			"web",
		);
		expect(f.basicAuth[0]?.secretName).toBe("legacy-password");
	});
});

describe("pending secret values", () => {
	const base = form({
		basicAuth: [
			user({ password: "correct horse" }),
			user({ username: "kept", secretName: "S1", stored: true }),
		],
		configMounts: [
			{
				rid: newRid(),
				mountPath: "/etc/app",
				files: [
					file({ name: "plain.conf", content: "a=1\n" }),
					file({ name: "token", secret: true, content: "s3cret" }),
					file({ name: "kept", secret: true, secretName: "S2", stored: true }),
				],
			},
		],
	});

	it("plans a write only for the values the user typed", () => {
		const plan = planSecretWrites(base, "web");
		expect(plan.map((w) => [w.path, w.secretName, w.exists])).toEqual([
			["basicAuth.users.0.password", "BASICAUTH_WEB_OPS", false],
			["configMounts.0.files.1.content", "CFGFILE_WEB_TOKEN", false],
		]);
	});

	it("plans a replacement for a stored secret that gets a new value", () => {
		const f = form({
			basicAuth: [user({ secretName: "S1", stored: true, password: "new-password-1" })],
		});
		expect(planSecretWrites(f, "web")).toMatchObject([{ secretName: "S1", exists: true }]);
	});

	it("never puts a value into the spec, its diff entries or the error text", () => {
		const built = buildSpec(base, "web");
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		const json = JSON.stringify(built.spec);
		expect(json).not.toContain("correct horse");
		expect(json).not.toContain("s3cret");
		expect(built.spec.basicAuth?.users[0]?.secretName).toBe("BASICAUTH_WEB_OPS");
		expect(built.spec.configMounts[0]?.files).toEqual([
			{ name: "plain.conf", content: "a=1\n" },
			{ name: "token", secret: true, secretName: "CFGFILE_WEB_TOKEN" },
			{ name: "kept", secret: true, secretName: "S2" },
		]);
		const entries = JSON.stringify(secretWriteEntries(planSecretWrites(base, "web")));
		expect(entries).not.toContain("correct horse");
		expect(entries).not.toContain("s3cret");
	});

	it("marks written rows stored, pins their names and drops the pending values", () => {
		const plan = planSecretWrites(base, "web");
		const next = markWritten(base, "web", plan);
		expect(next.basicAuth[0]).toMatchObject({
			secretName: "BASICAUTH_WEB_OPS",
			stored: true,
			password: "",
		});
		expect(next.configMounts[0]?.files[1]).toMatchObject({
			secretName: "CFGFILE_WEB_TOKEN",
			stored: true,
			content: "",
		});
		expect(planSecretWrites(next, "web")).toEqual([]);
		// a later rename of the service does not move the secrets
		expect(buildSpec(next, "renamed").ok).toBe(true);
		const again = buildSpec(next, "renamed");
		expect(again.ok && again.spec.basicAuth?.users[0]?.secretName).toBe("BASICAUTH_WEB_OPS");
	});

	it("only a partial run marks the written rows", () => {
		const plan = planSecretWrites(base, "web");
		const first = plan[0];
		if (!first) throw new Error("no plan");
		const next = markWritten(base, "web", [first]);
		expect(next.basicAuth[0]?.stored).toBe(true);
		expect(next.configMounts[0]?.files[1]?.stored).toBe(false);
		expect(planSecretWrites(next, "web")).toHaveLength(1);
	});

	it("words the review entries as created or replaced, without values", () => {
		const entries = secretWriteEntries([
			{ kind: "basicAuth", path: "p", label: "l", secretName: "A", value: "v", exists: false },
			{ kind: "configFile", path: "q", label: "l", secretName: "B", value: "v", exists: true },
		]);
		expect(entries).toEqual([
			{ section: "basicAuth", path: "secret A", kind: "added", after: "new secret (value hidden)" },
			{
				section: "configMounts",
				path: "secret B",
				kind: "changed",
				before: "stored value",
				after: "new value (hidden)",
			},
		]);
	});

	it("expects 'secret not found' only for references that are not stored yet", () => {
		expect([...pendingSecretPaths(base)].sort()).toEqual([
			"basicAuth.users.0.secretName",
			"configMounts.0.files.1.secretName",
		]);
	});
});

describe("secret input validation", () => {
	it("asks for a password for a new user and a content for a new secret file", () => {
		const issues = secretInputIssues(
			form({
				basicAuth: [user()],
				configMounts: [{ rid: newRid(), mountPath: "/etc/x", files: [file({ secret: true })] }],
			}),
		);
		expect(issues.map((i) => i.path)).toEqual([
			"basicAuth.users.0.password",
			"configMounts.0.files.0.content",
		]);
	});

	it("rejects short passwords but lets a stored user keep theirs", () => {
		expect(
			secretInputIssues(form({ basicAuth: [user({ password: "short" })] }))[0]?.message,
		).toMatch(/at least 8/);
		expect(
			secretInputIssues(form({ basicAuth: [user({ secretName: "S", stored: true })] })),
		).toEqual([]);
	});

	it("blocks building a spec until a new user has a password", () => {
		const built = buildSpec(form({ basicAuth: [user()] }), "web");
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path)).toContain("basicAuth.users.0.password");
	});
});

describe("generatePassword", () => {
	it("makes long random passwords from a look-alike free alphabet", () => {
		const a = generatePassword();
		const b = generatePassword();
		expect(a).toHaveLength(24);
		expect(a).not.toBe(b);
		expect(a).toMatch(/^[A-HJ-NP-Za-km-z2-9]+$/);
		expect(generatePassword(40)).toHaveLength(40);
	});
});
