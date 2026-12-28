import { describe, expect, it } from "vitest";
import { type FieldIssue, groupIssues, issuesAt, remapPath, violationToIssue } from "./issues";
import { sectionForPath, sectionsWithPaths } from "./sections/registry";
import { diffSpecs } from "./spec-diff";
import { toYaml } from "./spec-yaml";

const rows = { env: [], buildArgs: [] };

describe("preflight paths of the routing and mount fields", () => {
	const paths = [
		"redirects.0.toUrl",
		"redirects.2.fromHost",
		"wwwRedirect",
		"domains.0.certificateId",
		"ports.1.publish.hostPort",
		"ports.1.publish.bindAddress",
		"ports.0.publish",
		"configMounts.0.mountPath",
		"configMounts.1.files.0.secretName",
		"configMounts",
		"basicAuth.users.0.secretName",
		"basicAuth",
	];

	it("keeps them as they are, so they land on the field that renders them", () => {
		for (const path of paths) expect(remapPath(path, rows)).toBe(path);
		const issue = violationToIssue(
			{
				code: "REDIRECT_LOOP",
				severity: "error",
				path: "redirects.0.toUrl",
				message: "loop",
			},
			rows,
		);
		expect(issue).toMatchObject({
			path: "redirects.0.toUrl",
			origin: "policy",
			code: "REDIRECT_LOOP",
		});
		const map = groupIssues([issue satisfies FieldIssue]);
		expect(issuesAt(map, "redirects.0.toUrl")).toHaveLength(1);
	});

	it("routes each path to its section, published ports before the ports that contain them", () => {
		expect(sectionForPath("ports.1.container")).toBe("ports");
		expect(sectionForPath("ports.1.publish.hostPort")).toBe("publishedPorts");
		expect(sectionForPath("ports.1.publish")).toBe("publishedPorts");
		expect(sectionForPath("domains.0.certificateId")).toBe("domains");
		expect(sectionForPath("redirects.0.toUrl")).toBe("redirects");
		expect(sectionForPath("wwwRedirect")).toBe("redirects");
		expect(sectionForPath("basicAuth.users.0.secretName")).toBe("basicAuth");
		expect(sectionForPath("configMounts.0.files.0.name")).toBe("configFiles");
		expect(sectionForPath("configMounts")).toBe("configFiles");
		expect(sectionForPath("")).toBeNull();
		expect(
			[...sectionsWithPaths(["wwwRedirect", "configMounts", "ports.0.publish.hostPort"])].sort(),
		).toEqual(["configFiles", "publishedPorts", "redirects"]);
	});
});

const spec = {
	domains: [{ host: "shop.halloran.supply", port: 8080, path: "/", https: true }],
	redirects: [
		{ fromHost: "shop.halloran.supply", toUrl: "https://halloran.supply/", permanent: true },
	],
	wwwRedirect: "none",
	basicAuth: { users: [{ username: "ops", secretName: "BASICAUTH_WEB_OPS" }] },
	configMounts: [
		{
			mountPath: "/etc/shop",
			files: [
				{ name: "app.conf", content: "a=1\nb=2\n" },
				{ name: "token", secret: true, secretName: "CFGFILE_WEB_TOKEN" },
			],
		},
	],
};

describe("diff of the new fields", () => {
	it("matches mounts, files, users and redirects by identity", () => {
		const next = {
			...spec,
			redirects: [{ ...spec.redirects[0], permanent: false }],
			basicAuth: {
				users: [...spec.basicAuth.users, { username: "qa", secretName: "BASICAUTH_WEB_QA" }],
			},
			configMounts: [
				{
					mountPath: "/etc/shop",
					files: [
						{ name: "app.conf", content: "a=2\nb=2\n" },
						{ name: "token", secret: true, secretName: "CFGFILE_WEB_TOKEN" },
						{ name: "extra.conf", content: "x" },
					],
				},
			],
		};
		const entries = diffSpecs(spec, next);
		expect(entries.map((e) => [e.section, e.path, e.kind])).toEqual([
			["basicAuth", "basicAuth.users[qa]", "added"],
			["configMounts", "configMounts[/etc/shop].files[app.conf].content", "changed"],
			["configMounts", "configMounts[/etc/shop].files[extra.conf]", "added"],
			["redirects", "redirects[shop.halloran.supply/].permanent", "changed"],
		]);
	});

	it("treats a spec that predates the keys as having their defaults", () => {
		const { redirects, wwwRedirect, basicAuth, configMounts, ...old } = spec;
		void redirects;
		void wwwRedirect;
		void basicAuth;
		void configMounts;
		expect(
			diffSpecs(old, { ...old, redirects: [], wwwRedirect: "none", configMounts: [] }),
		).toEqual([]);
	});

	it("cuts very long file content so the review stays readable", () => {
		const long = "x".repeat(5000);
		const entries = diffSpecs(
			{ configMounts: [{ mountPath: "/etc/a", files: [{ name: "f", content: "" }] }] },
			{ configMounts: [{ mountPath: "/etc/a", files: [{ name: "f", content: long }] }] },
		);
		expect(entries[0]?.after?.length).toBeLessThan(500);
		expect(entries[0]?.after).toMatch(/4600 more characters/);
	});

	it("shows only the reference of a secret file", () => {
		const entries = diffSpecs(
			{ configMounts: [] },
			{
				configMounts: [
					{
						mountPath: "/etc/a",
						files: [{ name: "k", secret: true, secretName: "CFGFILE_WEB_K" }],
					},
				],
			},
		);
		const text = JSON.stringify(entries);
		expect(text).toContain("CFGFILE_WEB_K");
		expect(text).not.toContain("content");
	});
});

describe("yaml of the new fields", () => {
	it("prints a multi-line config file as a literal block", () => {
		const out = toYaml(spec);
		expect(out).toContain("content: |\n");
		expect(out).toContain("          a=1\n          b=2\n");
		expect(out).toContain("secretName: CFGFILE_WEB_TOKEN");
		expect(out).toContain("wwwRedirect: none");
		expect(out).toContain("permanent: true");
	});

	it("chooses the chomping indicator from the trailing newlines", () => {
		const lit = (content: string) => toYaml({ f: { content } });
		expect(lit("a\nb")).toBe("f:\n  content: |-\n    a\n    b\n");
		expect(lit("a\nb\n")).toBe("f:\n  content: |\n    a\n    b\n");
		expect(lit("a\n\n")).toBe("f:\n  content: |+\n    a\n\n");
	});

	it("falls back to a quoted string when a block would not round-trip", () => {
		expect(toYaml({ f: { content: " lead\nx" } })).toContain('content: " lead\\nx"');
		expect(toYaml({ f: { content: "a\r\nb" } })).toContain('content: "a\\r\\nb"');
		expect(toYaml({ f: { content: "single line" } })).toContain('content: "single line"');
	});

	it("never prints the content of a secret file because the spec does not hold it", () => {
		const out = toYaml({
			configMounts: [
				{ mountPath: "/etc/a", files: [{ name: "k", secret: true, secretName: "S" }] },
			],
		});
		expect(out).toBe(
			"configMounts:\n  - mountPath: /etc/a\n    files:\n      - name: k\n        secret: true\n        secretName: S\n",
		);
	});
});
