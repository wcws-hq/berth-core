import { describe, expect, it } from "vitest";
import { canBrowse, gitCreateInput, repositoryPath, validateGitForm } from "./git-model";

const base = {
	name: "Acme GitHub",
	kind: "github" as const,
	baseUrl: "",
	username: "",
	token: "ghp_x",
};

describe("validateGitForm", () => {
	it("accepts github cloud with only a token", () => {
		expect(validateGitForm(base)).toEqual({});
	});

	it("requires a server address for gitea and generic", () => {
		expect(validateGitForm({ ...base, kind: "gitea" }).baseUrl).toMatch(/server/);
		expect(validateGitForm({ ...base, kind: "generic" }).baseUrl).toBeDefined();
	});

	it("requires https for the server address", () => {
		expect(
			validateGitForm({ ...base, kind: "gitea", baseUrl: "http://git.example.com" }).baseUrl,
		).toMatch(/https/);
		expect(validateGitForm({ ...base, kind: "gitea", baseUrl: "git.example.com" }).baseUrl).toMatch(
			/full address/,
		);
	});

	it("requires the account username for bitbucket", () => {
		expect(validateGitForm({ ...base, kind: "bitbucket" }).username).toBeDefined();
		expect(validateGitForm({ ...base, kind: "bitbucket", username: "ops-team" })).toEqual({});
	});

	it("requires a token", () => {
		expect(validateGitForm({ ...base, token: "" }).token).toBeDefined();
	});
});

describe("gitCreateInput", () => {
	it("drops a server URL for bitbucket and a username for github", () => {
		expect(
			gitCreateInput({
				...base,
				kind: "bitbucket",
				baseUrl: "https://x.example",
				username: "ops-team",
			}),
		).toEqual({ name: "Acme GitHub", kind: "bitbucket", token: "ghp_x", username: "ops-team" });
		expect(gitCreateInput({ ...base, username: "ignored" })).toEqual({
			name: "Acme GitHub",
			kind: "github",
			token: "ghp_x",
		});
	});

	it("keeps a trimmed server URL for self-hosted kinds", () => {
		expect(
			gitCreateInput({ ...base, kind: "gitea", baseUrl: " https://git.example.com " }).baseUrl,
		).toBe("https://git.example.com");
	});
});

describe("canBrowse", () => {
	it("is off for generic hosts only", () => {
		expect(canBrowse("generic")).toBe(false);
		expect(canBrowse("gitlab")).toBe(true);
	});
});

describe("repositoryPath", () => {
	it("reads owner and name from https URLs with or without .git and slashes", () => {
		expect(repositoryPath("https://github.com/acme/web")).toBe("acme/web");
		expect(repositoryPath("https://github.com/acme/web.git")).toBe("acme/web");
		expect(repositoryPath(" https://github.com/acme/web.git/ ")).toBe("acme/web");
	});

	it("keeps nested GitLab groups whole", () => {
		expect(repositoryPath("https://gitlab.com/group/sub/team/app.git")).toBe("group/sub/team/app");
	});

	it("is null without both an owner and a name, or for other schemes", () => {
		expect(repositoryPath("")).toBeNull();
		expect(repositoryPath("not a url")).toBeNull();
		expect(repositoryPath("https://github.com/acme")).toBeNull();
		expect(repositoryPath("git@github.com:acme/web.git")).toBeNull();
	});
});
