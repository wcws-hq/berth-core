import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { type OutboundFetch, type SafeResponse, setOutboundFetch } from "../../safe-fetch";
import { inspectRepository, parseExposedPort } from "./inspect";
import type { ProviderCreds } from "./providers";

const creds: ProviderCreds = { kind: "github", baseUrl: null, username: null, token: "ghp_token" };

type Files = Record<string, string>;

/** A GitHub that serves the given files at the root of every repository and answers 404 for the rest. */
function githubWith(files: Files, seen: string[] = []): OutboundFetch {
	return async (req): Promise<SafeResponse> => {
		const { pathname } = req.url;
		if (pathname.endsWith("/user")) {
			return { status: 200, headers: {}, body: JSON.stringify({ login: "octo" }) };
		}
		const name = pathname.split("/contents/")[1] ?? "";
		seen.push(`${name}@${req.url.searchParams.get("ref") ?? ""}`);
		const body = files[name];
		return body === undefined
			? { status: 404, headers: {}, body: "{}" }
			: { status: 200, headers: {}, body };
	};
}

describe("parseExposedPort", () => {
	it("reads the first port of the last EXPOSE line", () => {
		expect(parseExposedPort("FROM node\nEXPOSE 8080\n")).toBe(8080);
		expect(parseExposedPort("FROM node AS build\nEXPOSE 3000\nFROM nginx\nEXPOSE 80 443\n")).toBe(
			80,
		);
		expect(parseExposedPort("expose 5000/tcp")).toBe(5000);
		expect(parseExposedPort("FROM x\r\nEXPOSE 9000\r\n")).toBe(9000);
	});

	it("ignores variables, comments and out of range numbers", () => {
		expect(parseExposedPort("EXPOSE ${PORT}")).toBeNull();
		expect(parseExposedPort("# EXPOSE 8080\nRUN echo hi")).toBeNull();
		expect(parseExposedPort("EXPOSE 70000")).toBeNull();
		expect(parseExposedPort("FROM x")).toBeNull();
	});
});

describe("inspectRepository", () => {
	it("finds a Dockerfile and its port, and asks for it at the chosen branch", async () => {
		const seen: string[] = [];
		const result = await inspectRepository(
			creds,
			"acme/shop",
			"develop",
			githubWith({ Dockerfile: "FROM node:22\nEXPOSE 4000\n" }, seen),
		);
		expect(result).toEqual({
			detected: true,
			kind: "dockerfile",
			build: "dockerfile",
			framework: null,
			port: 4000,
			files: ["Dockerfile"],
		});
		expect(seen).toEqual(["Dockerfile@develop"]);
	});

	it("reports a Dockerfile without EXPOSE as having no known port", async () => {
		const result = await inspectRepository(
			creds,
			"acme/shop",
			"main",
			githubWith({ Dockerfile: "FROM node:22\n" }),
		);
		expect(result).toMatchObject({ detected: true, build: "dockerfile", port: null });
	});

	it("prefers the Dockerfile over a package.json", async () => {
		const result = await inspectRepository(
			creds,
			"acme/shop",
			"main",
			githubWith({ Dockerfile: "FROM node\nEXPOSE 80", "package.json": "{}" }),
		);
		expect(result).toMatchObject({ kind: "dockerfile" });
	});

	it("names the framework of a Node project and builds it automatically", async () => {
		const result = await inspectRepository(
			creds,
			"acme/site",
			"main",
			githubWith({ "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }) }),
		);
		expect(result).toEqual({
			detected: true,
			kind: "node",
			build: "nixpacks",
			framework: "Next.js",
			port: null,
			files: ["package.json"],
		});
	});

	it("still detects Node when package.json is unreadable or names no framework", async () => {
		const broken = await inspectRepository(
			creds,
			"acme/site",
			"main",
			githubWith({ "package.json": "{ not json" }),
		);
		expect(broken).toMatchObject({ detected: true, kind: "node", framework: null });
		const plain = await inspectRepository(
			creds,
			"acme/site",
			"main",
			githubWith({ "package.json": JSON.stringify({ dependencies: { left: "1" } }) }),
		);
		expect(plain).toMatchObject({ detected: true, kind: "node", framework: null });
	});

	it("detects other languages and a plain static site", async () => {
		const python = await inspectRepository(
			creds,
			"acme/api",
			"main",
			githubWith({ "requirements.txt": "flask" }),
		);
		expect(python).toMatchObject({ detected: true, kind: "python", build: "nixpacks" });
		const go = await inspectRepository(
			creds,
			"acme/api",
			"main",
			githubWith({ "go.mod": "module x" }),
		);
		expect(go).toMatchObject({ detected: true, kind: "go" });
		const site = await inspectRepository(
			creds,
			"acme/site",
			"main",
			githubWith({ "index.html": "<html></html>" }),
		);
		expect(site).toMatchObject({ detected: true, kind: "static", build: "static", port: 8080 });
	});

	it("says so plainly when nothing is recognised", async () => {
		const result = await inspectRepository(creds, "acme/notes", "main", githubWith({}));
		expect(result).toEqual({
			detected: false,
			reason: "No Dockerfile, package.json or other known file at the top of the repository.",
		});
	});

	it("falls back instead of failing when the provider refuses or has no API", async () => {
		const refused: OutboundFetch = async () => ({ status: 401, headers: {}, body: "{}" });
		const bad = await inspectRepository(creds, "acme/shop", "main", refused);
		expect(bad).toEqual({
			detected: false,
			reason: "The Git provider could not be read for this repository.",
		});
		const generic = await inspectRepository(
			{ kind: "generic", baseUrl: "https://git.example.com", username: null, token: "t" },
			"acme/shop",
			"main",
			githubWith({}),
		);
		expect(generic.detected).toBe(false);
	});
});

describe("gitProvider.inspectRepository", () => {
	let h: Harness;
	let owner: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let providerId: string;

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Inspect");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["project:read"]),
			"no-provider-access",
		);
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		setOutboundFetch(githubWith({ Dockerfile: "FROM node\nEXPOSE 3001\n" }));
		providerId = (
			await owner.caller.gitProvider.create({ name: "gh", kind: "github", token: "ghp_x" })
		).id;
	});
	afterAll(async () => {
		setOutboundFetch(null);
		await h.close();
	});

	it("returns the detection for a repository of the organization's provider", async () => {
		const result = await owner.caller.gitProvider.inspectRepository({
			id: providerId,
			repository: "acme/shop",
			ref: "main",
		});
		expect(result).toMatchObject({ detected: true, kind: "dockerfile", port: 3001 });
	});

	it("needs permission to read git providers", async () => {
		expect(
			await codeOf(() =>
				viewer.caller.gitProvider.inspectRepository({
					id: providerId,
					repository: "acme/shop",
					ref: "main",
				}),
			),
		).toBe("FORBIDDEN");
	});

	it("refuses a provider of another organization", async () => {
		expect(
			await codeOf(() =>
				outsider.caller.gitProvider.inspectRepository({
					id: providerId,
					repository: "acme/shop",
					ref: "main",
				}),
			),
		).toBe("NOT_FOUND");
	});

	it("rejects repository paths that could change the API request", async () => {
		for (const repository of ["../etc/passwd", "a/b/../c", "acme/shop?x=1"]) {
			expect(
				await codeOf(() =>
					owner.caller.gitProvider.inspectRepository({ id: providerId, repository, ref: "main" }),
				),
				repository,
			).toBe("BAD_REQUEST");
		}
		expect(
			await codeOf(() =>
				owner.caller.gitProvider.inspectRepository({
					id: providerId,
					repository: "acme/shop",
					ref: "main branch",
				}),
			),
		).toBe("BAD_REQUEST");
	});
});
