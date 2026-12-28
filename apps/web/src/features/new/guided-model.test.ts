import { describe, expect, it } from "vitest";
import { buildSpec, defaultSpecForm } from "@/features/services/spec-form";
import {
	addPastedEnv,
	envIssues,
	isSensitiveName,
	newEnvRow,
	renameEnvRow,
	toggleEnvSecret,
} from "./env-input";
import { peekHandoff, setHandoff } from "./flow-memory";
import {
	appBuild,
	appDatabase,
	appName,
	appPort,
	buildGuidedForm,
	type Detection,
	emptyDraft,
	hasProblems,
	mapIssues,
	missingPermissionMessage,
	newDatabaseChoice,
	requiredPermissions,
	validateDraft,
} from "./guided-model";
import { explainFailure, progressSteps, siteUrl } from "./progress-model";

const generated = { host: "shop.93-184-216-34.sslip.io", source: "server-address" as const };
const dockerfile: Detection = {
	detected: true,
	kind: "dockerfile",
	build: "dockerfile",
	framework: null,
	port: 8080,
	files: ["Dockerfile"],
};
const repo = {
	providerId: "git_1",
	fullName: "acme/Shop-Front",
	cloneUrl: "https://github.com/acme/shop-front.git",
	defaultBranch: "main",
};

describe("env paste parsing", () => {
	it("reads quotes, comments, blank lines and export prefixes", () => {
		const text = [
			"# comment",
			"",
			"export A=1",
			'B="two words"',
			"C='x # y'",
			"D=plain # note",
		].join("\n");
		const { rows, added } = addPastedEnv([], text);
		expect(added).toBe(4);
		expect(rows.map((r) => [r.key, r.value])).toEqual([
			["A", "1"],
			["B", "two words"],
			["C", "x # y"],
			["D", "plain"],
		]);
	});

	it("updates a listed variable in place and keeps its lock choice", () => {
		const first = addPastedEnv([], "API_TOKEN=old\nLOG=info");
		const toggled = first.rows.map((r) => (r.key === "API_TOKEN" ? toggleEnvSecret(r) : r));
		const next = addPastedEnv(toggled, "API_TOKEN=new");
		expect(next.updated).toBe(1);
		expect(next.rows[0]).toMatchObject({ key: "API_TOKEN", value: "new", secret: false });
	});

	it("locks sensitive names automatically, except public build variables", () => {
		for (const k of ["STRIPE_SECRET_KEY", "API_KEY", "apiKey", "GITHUB_TOKEN", "DB_PASSWORD"]) {
			expect(isSensitiveName(k), k).toBe(true);
		}
		for (const k of ["LOG_LEVEL", "KEYBOARD", "NEXT_PUBLIC_STRIPE_KEY", "VITE_API_KEY", ""]) {
			expect(isSensitiveName(k), k).toBe(false);
		}
	});

	it("a rename decides the lock until the lock was flipped by hand", () => {
		expect(renameEnvRow(newEnvRow("X"), "X_TOKEN").secret).toBe(true);
		expect(renameEnvRow(toggleEnvSecret(newEnvRow("X_TOKEN")), "LOG").secret).toBe(false);
	});

	it("flags empty secrets, duplicates and bad names", () => {
		const rows = [
			{ ...newEnvRow("A_SECRET", ""), rid: "1" },
			{ ...newEnvRow("A", "1"), rid: "2" },
			{ ...newEnvRow("A", "2"), rid: "3" },
			{ ...newEnvRow("1bad", "x"), rid: "4" },
		];
		expect(envIssues(rows).map((i) => `${i.rid}:${i.field}`)).toEqual([
			"1:value",
			"3:key",
			"4:key",
		]);
	});
});

describe("guided draft", () => {
	it("derives name, build and port from the repository and the detection", () => {
		const d = { ...emptyDraft("git"), repo };
		expect(appName(d)).toBe("shop-front");
		expect(appBuild(d, dockerfile).kind).toBe("dockerfile");
		expect(appPort(d, dockerfile)).toBe("8080");
		expect(appPort(d, undefined)).toBe("3000");
		const fallback = { detected: false, reason: "none" } as const;
		expect(appBuild(d, fallback)).toMatchObject({
			kind: "dockerfile",
			dockerfilePath: "Dockerfile",
		});
		expect(appPort({ ...d, port: "9000" }, dockerfile)).toBe("9000");
	});

	it("builds the same spec the advanced form builds from the same answers", () => {
		const draft = {
			...emptyDraft("git"),
			repo,
			env: [newEnvRow("LOG_LEVEL", "info")],
			database: newDatabaseChoice("postgres"),
		};
		const guided = buildSpec(
			buildGuidedForm(draft, { nodeId: "nod_1", detection: dockerfile, generated }),
			"shop-front",
		);
		const advancedForm = defaultSpecForm("nod_1");
		const advanced = buildSpec(
			{
				...advancedForm,
				sourceType: "git",
				repoUrl: repo.cloneUrl,
				ref: "main",
				gitProviderId: "git_1",
				buildType: "dockerfile",
				dockerfilePath: "Dockerfile",
				ports: [
					{
						rid: "p",
						container: "8080",
						protocol: "tcp",
						publish: false,
						hostPort: "",
						bindAddress: "",
					},
				],
				env: [{ rid: "e", key: "LOG_LEVEL", value: "info" }],
				databaseLinks: [{ rid: "l", env: "DATABASE_URL", service: "shop-front-db", part: "url" }],
				domains: [
					{
						rid: "d",
						host: generated.host,
						port: "8080",
						path: "/",
						https: true,
						certificateId: "",
						dnsProviderId: "",
					},
				],
			},
			"shop-front",
		);
		expect(guided.ok).toBe(true);
		expect(advanced.ok).toBe(true);
		if (guided.ok && advanced.ok) expect(guided.spec).toEqual(advanced.spec);
	});

	it("locked variables become secret references with a pending value, never plain env", () => {
		const draft = {
			...emptyDraft("image"),
			image: "nginx:1.27",
			env: [newEnvRow("API_TOKEN", "s3cret")],
		};
		const form = buildGuidedForm(draft, { nodeId: "nod_1", detection: undefined, generated: null });
		expect(form.env).toEqual([]);
		expect(form.secretEnv[0]).toMatchObject({ name: "API_TOKEN", value: "s3cret" });
		const built = buildSpec(form, "web");
		expect(built.ok && JSON.stringify(built.spec)).not.toContain("s3cret");
	});

	it("offers no generated domain without an address and never invents one", () => {
		const draft = { ...emptyDraft("image"), image: "nginx" };
		const form = buildGuidedForm(draft, { nodeId: "n", detection: undefined, generated: null });
		expect(form.domains).toEqual([]);
		const custom = buildGuidedForm(
			{ ...draft, domain: { mode: "custom", host: " App.Example.com " } },
			{ nodeId: "n", detection: undefined, generated: null },
		);
		expect(custom.domains[0]?.host).toBe("app.example.com");
	});

	it("names the database after the app and links it with the engine's usual variable", () => {
		const d = { ...emptyDraft("image"), image: "nginx", name: "shop" };
		expect(appDatabase({ ...d, database: newDatabaseChoice("redis") })).toEqual({
			engine: "redis",
			name: "shop-db",
			linkEnv: "REDIS_URL",
			existing: false,
		});
		expect(appDatabase({ ...d, database: newDatabaseChoice("mongo") })?.linkEnv).toBe(
			"MONGODB_URI",
		);
		expect(
			appDatabase({ ...d, database: { kind: "new", engine: "mysql", name: "m", linkEnv: "DB" } }),
		).toMatchObject({ name: "m", linkEnv: "DB" });
	});

	it("validates in plain words", () => {
		const bad = validateDraft(
			{
				...emptyDraft("image"),
				name: "Bad Name",
				port: "99999",
				domain: { mode: "custom", host: "https://x.com/a" },
				env: [newEnvRow("A_TOKEN", "")],
			},
			{ detection: undefined },
		);
		expect(bad.name).toMatch(/lowercase/);
		expect(bad.image).toMatch(/image name/);
		expect(bad.port).toMatch(/1 and 65535/);
		expect(bad.domain).toMatch(/without https/);
		expect(bad.env).toHaveLength(1);
		expect(hasProblems(bad)).toBe(true);
		const good = validateDraft(
			{ ...emptyDraft("image"), image: "nginx:1.27", name: "web" },
			{ detection: undefined },
		);
		expect(hasProblems(good)).toBe(false);
	});

	it("maps API and form issues onto fields", () => {
		const issue = (path: string, message: string) => ({
			path,
			message,
			severity: "error" as const,
			origin: "api" as const,
		});
		const { problems, general } = mapIssues([
			issue("name", "taken"),
			issue("ports.0.container", "bad port"),
			issue("databaseLinks.0.env", "dup"),
			issue("resources.cpuMillis", "too much"),
		]);
		expect(problems).toMatchObject({ name: "taken", port: "bad port", linkEnv: "dup" });
		expect(general).toEqual(["too much"]);
	});
});

describe("permissions", () => {
	it("requires everything the draft uses and names what is missing", () => {
		const d = { ...emptyDraft("image"), database: newDatabaseChoice("postgres") };
		const needed = requiredPermissions(d, { newProject: true, newEnvironment: false });
		expect(needed).toEqual(
			expect.arrayContaining([
				"service:create",
				"service:deploy",
				"project:create",
				"environment:create",
				"secret:create",
			]),
		);
		const message = missingPermissionMessage(needed, (p) => p === "service:create");
		expect(message).toContain("create projects");
		expect(message).toContain("store secrets");
		expect(missingPermissionMessage(needed, () => true)).toBeNull();
	});
});

describe("hand-off memory", () => {
	it("is found only for the same project and environment", () => {
		setHandoff({
			projectId: "p",
			environmentId: "e",
			form: defaultSpecForm("n"),
			name: "x",
			database: null,
		});
		expect(peekHandoff("p", "e")?.name).toBe("x");
		expect(peekHandoff("p", "other")).toBeNull();
	});
});

describe("progress", () => {
	it("walks queued, building, starting, live", () => {
		const states = (s: Parameters<typeof progressSteps>[0]) =>
			progressSteps(s, { image: false }).map((x) => x.state);
		expect(states("queued")).toEqual(["current", "pending", "pending", "pending"]);
		expect(states("building")).toEqual(["done", "current", "pending", "pending"]);
		expect(states("healthcheck")).toEqual(["done", "done", "current", "pending"]);
		expect(states("succeeded")).toEqual(["done", "done", "done", "done"]);
		expect(progressSteps("queued", { image: true })[1]?.label).toBe("Preparing");
	});

	it("marks the step a failure stopped at and explains it", () => {
		const steps = progressSteps("failed", { image: false, failedAt: "healthcheck" });
		expect(steps.map((s) => s.state)).toEqual(["done", "done", "failed", "pending"]);
		const help = explainFailure({
			status: "failed",
			error: "unhealthy",
			step: "starting",
			source: "git",
			port: 3000,
		});
		expect(help.body).toContain("port 3000");
		expect(help.actions).toContain("app-settings");
		expect(
			explainFailure({
				status: "failed",
				error: "pull access denied",
				step: "building",
				source: "image",
				port: null,
			}).actions,
		).toContain("registries");
	});

	it("builds the site address from the first domain", () => {
		expect(siteUrl([{ host: "a.example.com", https: true, path: "/" }])).toBe(
			"https://a.example.com",
		);
		expect(siteUrl([])).toBeNull();
	});
});
