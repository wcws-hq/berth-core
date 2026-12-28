import { describe, expect, it } from "vitest";
import { sectionForPath } from "./sections/registry";
import { buildSpec, defaultSpecForm, newRid, specToForm } from "./spec-form";

const valid = () => ({ ...defaultSpecForm("nod_1"), image: "nginx:1.27", ports: [] });

const issuePaths = (form: ReturnType<typeof valid>): string[] => {
	const built = buildSpec(form, "web");
	return built.ok ? [] : built.issues.map((i) => i.path);
};

describe("Advanced fields in the form model", () => {
	it("defaults leave the spec as it was: no ulimits, no user, no hostname, no networks", () => {
		const built = buildSpec(valid(), "web");
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec).toMatchObject({
			ulimits: [],
			restartPolicy: "unless-stopped",
			extraNetworks: [],
		});
		expect(built.spec.user).toBeUndefined();
		expect(built.spec.hostname).toBeUndefined();
	});

	it("round-trips every advanced field through the form", () => {
		const form = {
			...valid(),
			ulimits: [{ rid: newRid(), name: "nofile" as const, soft: "1024", hard: "65536" }],
			restartPolicy: "on-failure" as const,
			user: "1000:1000",
			hostname: "app-1",
			extraNetworks: [{ rid: newRid(), name: "shared-db" }],
			command: "node",
			args: "server.js\n--port=80",
			workdir: "/app",
		};
		const built = buildSpec(form, "web");
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec).toMatchObject({
			ulimits: [{ name: "nofile", soft: 1024, hard: 65536 }],
			restartPolicy: "on-failure",
			user: "1000:1000",
			hostname: "app-1",
			extraNetworks: ["shared-db"],
			command: ["node"],
			args: ["server.js", "--port=80"],
			workdir: "/app",
		});
		const back = specToForm(built.spec);
		expect(back).toMatchObject({
			restartPolicy: "on-failure",
			user: "1000:1000",
			hostname: "app-1",
			command: "node",
			workdir: "/app",
		});
		expect(back.ulimits.map(({ name, soft, hard }) => ({ name, soft, hard }))).toEqual([
			{ name: "nofile", soft: "1024", hard: "65536" },
		]);
		expect(back.extraNetworks.map((n) => n.name)).toEqual(["shared-db"]);
	});

	it("reads a spec saved before these fields existed", () => {
		const built = buildSpec(valid(), "web");
		if (!built.ok) throw new Error("fixture must build");
		const { ulimits: _u, restartPolicy: _r, extraNetworks: _e, ...old } = built.spec;
		const form = specToForm(old as typeof built.spec);
		expect(form).toMatchObject({ ulimits: [], restartPolicy: "unless-stopped", extraNetworks: [] });
	});

	it("reports a soft limit above the hard limit on the soft field", () => {
		const form = {
			...valid(),
			ulimits: [{ rid: newRid(), name: "nofile" as const, soft: "100", hard: "10" }],
		};
		expect(issuePaths(form)).toContain("ulimits.0.soft");
	});

	it("reports a duplicate limit, a bad user, a bad hostname and a bad network name", () => {
		const row = { name: "nofile" as const, soft: "1", hard: "2" };
		expect(
			issuePaths({
				...valid(),
				ulimits: [
					{ rid: newRid(), ...row },
					{ rid: newRid(), ...row },
				],
			}),
		).toContain("ulimits");
		expect(issuePaths({ ...valid(), user: "root" })).toContain("user");
		expect(issuePaths({ ...valid(), hostname: "Not Valid" })).toContain("hostname");
		expect(
			issuePaths({ ...valid(), extraNetworks: [{ rid: newRid(), name: "bad name" }] }),
		).toContain("extraNetworks.0");
	});

	it("routes the advanced paths to the Advanced section, and the start command with them", () => {
		for (const path of [
			"ulimits",
			"ulimits.0.soft",
			"restartPolicy",
			"user",
			"hostname",
			"extraNetworks.0",
			"command",
			"args.1",
			"workdir",
		]) {
			expect(sectionForPath(path), path).toBe("advanced");
		}
		expect(sectionForPath("source.build.argSecrets.0.name")).toBe("source");
	});
});

describe("release command in the form model", () => {
	it("is absent by default and leaves the spec without it", () => {
		const built = buildSpec(valid(), "web");
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.releaseCommand).toBeUndefined();
		expect(built.spec.releaseTimeoutSec).toBeUndefined();
		expect(specToForm(built.spec)).toMatchObject({ releaseCommand: "", releaseTimeoutSec: "" });
	});

	it("splits the text into an argument list and shows it back as text", () => {
		const built = buildSpec(
			{
				...valid(),
				releaseCommand: `sh -c "npx prisma migrate deploy && node seed.js"`,
				releaseTimeoutSec: "900",
			},
			"web",
		);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.releaseCommand).toEqual([
			"sh",
			"-c",
			"npx prisma migrate deploy && node seed.js",
		]);
		expect(built.spec.releaseTimeoutSec).toBe(900);
		expect(specToForm(built.spec)).toMatchObject({
			releaseCommand: "sh -c 'npx prisma migrate deploy && node seed.js'",
			releaseTimeoutSec: "900",
		});
	});

	it("blames the release field for a quote that is not closed", () => {
		expect(issuePaths({ ...valid(), releaseCommand: `sh -c "oops` })).toEqual(["releaseCommand"]);
	});

	it("lets the schema refuse an empty program, too many arguments and a time limit out of range", () => {
		expect(issuePaths({ ...valid(), releaseCommand: `"" arg` })).toContain("releaseCommand");
		expect(
			issuePaths({ ...valid(), releaseCommand: Array.from({ length: 65 }, () => "a").join(" ") }),
		).toContain("releaseCommand");
		expect(issuePaths({ ...valid(), releaseCommand: "true", releaseTimeoutSec: "1801" })).toContain(
			"releaseTimeoutSec",
		);
		expect(issuePaths({ ...valid(), releaseCommand: "true", releaseTimeoutSec: "0" })).toContain(
			"releaseTimeoutSec",
		);
	});

	it("routes the release paths to the Advanced section", () => {
		for (const path of ["releaseCommand", "releaseCommand.3", "releaseTimeoutSec"]) {
			expect(sectionForPath(path), path).toBe("advanced");
		}
	});
});

describe("build secrets in the form model", () => {
	const git = {
		...valid(),
		sourceType: "git" as const,
		repoUrl: "https://git.example.com/acme/shop.git",
		buildType: "dockerfile" as const,
	};

	it("keeps only the secret name and round-trips", () => {
		const form = {
			...git,
			buildArgs: [{ rid: newRid(), key: "PLAIN", value: "1" }],
			buildArgSecrets: [{ rid: newRid(), name: "NPM_TOKEN", secretName: "npm-token" }],
		};
		const built = buildSpec(form, "web");
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.source).toMatchObject({
			build: { argSecrets: [{ name: "NPM_TOKEN", secretName: "npm-token" }] },
		});
		expect(specToForm(built.spec).buildArgSecrets).toMatchObject([
			{ name: "NPM_TOKEN", secretName: "npm-token" },
		]);
	});

	it("rejects a name that is both a plain argument and a secret, on the secret row", () => {
		const form = {
			...git,
			buildArgs: [{ rid: newRid(), key: "NPM_TOKEN", value: "1" }],
			buildArgSecrets: [{ rid: newRid(), name: "NPM_TOKEN", secretName: "npm-token" }],
		};
		expect(issuePaths(form)).toContain("source.build.argSecrets.0.name");
	});

	it("drops build secrets when the build is not a Dockerfile", () => {
		const form = {
			...git,
			buildType: "nixpacks" as const,
			buildArgSecrets: [{ rid: newRid(), name: "NPM_TOKEN", secretName: "npm-token" }],
		};
		const built = buildSpec(form, "web");
		expect(built.ok).toBe(true);
		if (built.ok) expect(built.spec.source).toMatchObject({ build: { type: "nixpacks" } });
	});
});
