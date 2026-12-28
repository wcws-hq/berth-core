import { gitProvider, service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import {
	type FakeProviderApi,
	fakeProviderApi,
	type RecordedRequest,
} from "../../../test/integrations";
import { setOutboundFetch } from "../../safe-fetch";
import { resolveGitToken, tokenAad, webhookSecretAad } from "./service";

describe("gitProvider module", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let outsider: Actor;
	let orgId: string;
	let nodeId: string;
	let api: FakeProviderApi;
	let requests: RecordedRequest[];

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Providers");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		outsider = await h.addUser(await h.createOrg("Other"), "owner");
		nodeId = await h.addNode(orgId);
		api = fakeProviderApi();
		requests = api.requests;
		setOutboundFetch(api.fetcher);
	});
	afterAll(async () => {
		setOutboundFetch(null);
		await h.close();
	});
	afterEach(() => {
		requests.length = 0;
	});

	const github = (name: string, token = "ghp_secrettoken") => ({
		name,
		kind: "github" as const,
		token,
	});

	it("validates the token against each provider's API and stores envelopes only", async () => {
		const gh = await owner.caller.gitProvider.create(github("gh"));
		expect(requests[0]?.url).toBe("https://api.github.com/user");
		expect(requests[0]?.headers.authorization).toBe("Bearer ghp_secrettoken");
		expect(gh).toMatchObject({ kind: "github", account: "octo", baseUrl: null });

		await owner.caller.gitProvider.create({ name: "gl", kind: "gitlab", token: "glpat-abc" });
		expect(requests[1]?.url).toBe("https://gitlab.com/api/v4/user");
		expect(requests[1]?.headers["private-token"]).toBe("glpat-abc");

		await owner.caller.gitProvider.create({
			name: "gitea",
			kind: "gitea",
			baseUrl: "https://git.example.com/",
			token: "gitea-token",
		});
		expect(requests[2]?.url).toBe("https://git.example.com/api/v1/user");
		expect(requests[2]?.headers.authorization).toBe("token gitea-token");

		await owner.caller.gitProvider.create({
			name: "bb",
			kind: "bitbucket",
			username: "alice",
			token: "app-password",
		});
		expect(requests[3]?.url).toBe("https://api.bitbucket.org/2.0/user");
		expect(requests[3]?.headers.authorization).toBe(
			`Basic ${Buffer.from("alice:app-password").toString("base64")}`,
		);

		await owner.caller.gitProvider.create({
			name: "ghe",
			kind: "github",
			baseUrl: "https://ghe.example.com",
			token: "ghe-token",
		});
		expect(requests[4]?.url).toBe("https://ghe.example.com/api/v3/user");

		await owner.caller.gitProvider.create({
			name: "plain",
			kind: "generic",
			baseUrl: "https://git.plain.example",
			username: "robot",
			token: "plain-token",
		});

		const row = (await h.db.db.select().from(gitProvider).where(eq(gitProvider.id, gh.id)))[0];
		if (!row?.token) throw new Error("row missing");
		expect(row.token.startsWith("wenv1.")).toBe(true);
		expect(row.webhookSecret.startsWith("wenv1.")).toBe(true);
		expect(h.deps.keyring.decrypt(row.token, tokenAad(gh.id))).toBe("ghp_secrettoken");
		const secret = h.deps.keyring.decrypt(row.webhookSecret, webhookSecretAad(gh.id));
		expect(secret.length).toBeGreaterThanOrEqual(32);
		expect(() => h.deps.keyring.decrypt(row.token ?? "", webhookSecretAad(gh.id))).toThrow();

		const dump = JSON.stringify([gh, await owner.caller.gitProvider.list({})]);
		expect(dump).not.toContain("ghp_secrettoken");
		expect(dump).not.toContain(secret);
		expect(dump).not.toContain("wenv1.");
		const audit = await owner.caller.audit.list({ action: "gitProvider.create" });
		expect(JSON.stringify(audit.items)).not.toContain("ghp_secrettoken");
	});

	it("stores nothing when the provider rejects the token", async () => {
		const before = (await owner.caller.gitProvider.list({ limit: 200 })).items.length;
		expect(
			await codeOf(() => owner.caller.gitProvider.create(github("rejected", "bad-token"))),
		).toBe("BAD_REQUEST");
		expect((await owner.caller.gitProvider.list({ limit: 200 })).items).toHaveLength(before);
	});

	it("enforces per-kind required fields", async () => {
		const call = (input: Parameters<typeof owner.caller.gitProvider.create>[0]) =>
			codeOf(() => owner.caller.gitProvider.create(input));
		expect(await call({ name: "a", kind: "gitea", token: "t" })).toBe("BAD_REQUEST");
		expect(await call({ name: "b", kind: "generic", token: "t" })).toBe("BAD_REQUEST");
		expect(await call({ name: "c", kind: "bitbucket", token: "t" })).toBe("BAD_REQUEST");
		expect(
			await call({
				name: "d",
				kind: "bitbucket",
				username: "u",
				baseUrl: "https://x.example",
				token: "t",
			}),
		).toBe("BAD_REQUEST");
		expect(await call({ name: "e", kind: "nope" as "github", token: "t" })).toBe("BAD_REQUEST");
		expect(requests).toHaveLength(0);
	});

	it("blocks private, loopback, metadata and non-https provider URLs before any request", async () => {
		const urls = [
			"http://git.example.com",
			"https://169.254.169.254",
			"https://10.0.0.8",
			"https://192.168.0.1:8443",
			"https://127.0.0.1",
			"https://[::1]",
			"https://localhost",
			"https://gitea.internal",
			"https://user:pw@git.example.com",
			"ftp://git.example.com",
			"not a url",
		];
		for (const baseUrl of urls) {
			expect(
				await codeOf(() =>
					owner.caller.gitProvider.create({ name: "ssrf", kind: "gitea", baseUrl, token: "t" }),
				),
				baseUrl,
			).toBe("BAD_REQUEST");
		}
		expect(requests).toHaveLength(0);
	});

	it("blocks names that resolve to internal addresses when the real guard is active", async () => {
		setOutboundFetch(null);
		try {
			// "does-not-exist.invalid" cannot resolve; the guard reports it without leaking resolver detail.
			expect(
				await codeOf(() =>
					owner.caller.gitProvider.create({
						name: "unresolvable",
						kind: "gitea",
						baseUrl: "https://does-not-exist.invalid",
						token: "t",
					}),
				),
			).toBe("BAD_REQUEST");
		} finally {
			setOutboundFetch(api.fetcher);
		}
	});

	it("lists repositories and branches in pages with opaque cursors", async () => {
		const gh = await owner.caller.gitProvider.create(github("pager"));
		const first = await owner.caller.gitProvider.repositories({ id: gh.id, limit: 2 });
		expect(first.items.map((r) => r.fullName)).toEqual(["acme/repo-1", "acme/repo-2"]);
		expect(first.items[0]).toMatchObject({
			cloneUrl: "https://github.com/acme/repo-1.git",
			defaultBranch: "main",
		});
		expect(first.nextCursor).not.toBeNull();
		const second = await owner.caller.gitProvider.repositories({
			id: gh.id,
			limit: 2,
			cursor: first.nextCursor ?? "",
		});
		expect(second.items.map((r) => r.fullName)).toEqual(["acme/repo-3", "acme/repo-4"]);
		const last = await owner.caller.gitProvider.repositories({
			id: gh.id,
			limit: 2,
			cursor: second.nextCursor ?? "",
		});
		expect(last.items.map((r) => r.fullName)).toEqual(["acme/repo-5"]);
		expect(last.nextCursor).toBeNull();

		const branches = await owner.caller.gitProvider.branches({
			id: gh.id,
			repository: "acme/repo-1",
		});
		expect(branches.items.map((b) => b.name)).toEqual(["main", "develop", "release"]);
		expect(branches.items[0]?.protected).toBe(true);

		const gl = await owner.caller.gitProvider.create({
			name: "gl-pager",
			kind: "gitlab",
			token: "t",
		});
		const projects = await owner.caller.gitProvider.repositories({ id: gl.id });
		expect(projects.items[0]?.fullName).toBe("acme/repo-1");
		expect(requests.at(-1)?.url).toContain("https://gitlab.com/api/v4/projects?");
		await owner.caller.gitProvider.branches({ id: gl.id, repository: "acme/sub/repo-1" });
		expect(requests.at(-1)?.url).toContain("/projects/acme%2Fsub%2Frepo-1/repository/branches");
	});

	it("rejects repository paths that could alter the API request, and generic browsing", async () => {
		const gh = await owner.caller.gitProvider.create(github("paths"));
		requests.length = 0;
		for (const repository of [
			"../etc/passwd",
			"acme",
			"acme/../x",
			"acme/repo?x=1",
			"a b/c",
			"acme//repo",
		]) {
			expect(
				await codeOf(() => owner.caller.gitProvider.branches({ id: gh.id, repository })),
				repository,
			).toBe("BAD_REQUEST");
		}
		expect(requests).toHaveLength(0);
		const generic = await owner.caller.gitProvider.create({
			name: "generic-browse",
			kind: "generic",
			baseUrl: "https://git.plain.example",
			token: "t",
		});
		expect(await codeOf(() => owner.caller.gitProvider.repositories({ id: generic.id }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("reveals the webhook secret only through the audited webhookInfo", async () => {
		const gh = await owner.caller.gitProvider.create(github("hooks"));
		const info = await owner.caller.gitProvider.webhookInfo({ id: gh.id });
		expect(info.url).toBe(`http://localhost:4100/hooks/git/${gh.id}`);
		const row = (await h.db.db.select().from(gitProvider).where(eq(gitProvider.id, gh.id)))[0];
		expect(info.secret).toBe(
			h.deps.keyring.decrypt(row?.webhookSecret ?? "", webhookSecretAad(gh.id)),
		);
		expect(info.events).toContain("pull_request");
		const audit = await owner.caller.audit.list({
			action: "gitProvider.reveal_webhook",
			resourceId: gh.id,
		});
		expect(audit.items).toHaveLength(1);
		expect(JSON.stringify(audit.items)).not.toContain(info.secret);
		expect(await codeOf(() => developer.caller.gitProvider.webhookInfo({ id: gh.id }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => admin.caller.gitProvider.webhookInfo({ id: gh.id }))).toBe("OK");
	});

	it("refuses to delete a provider a service uses, and deletes an unused one with audit", async () => {
		const gh = await owner.caller.gitProvider.create(github("deletable"));
		const project = await owner.caller.project.create({ name: "Git project" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const svc = await owner.caller.service.create({
			environmentId: env.id,
			name: "from-git",
			spec: sampleSpec(nodeId, {
				source: {
					type: "git",
					repoUrl: "https://github.com/acme/repo-1.git",
					ref: "main",
					gitProviderId: gh.id,
				},
			}),
		});
		expect(await codeOf(() => owner.caller.gitProvider.delete({ id: gh.id }))).toBe("CONFLICT");

		// Webhook behaviour flags need a git source linked to a provider.
		const flagged = await owner.caller.service.setTriggers({
			id: svc.id,
			autoDeploy: true,
			previewsEnabled: true,
		});
		expect(flagged).toMatchObject({ autoDeploy: true, previewsEnabled: true });
		const image = await owner.caller.service.create({
			environmentId: env.id,
			name: "from-image",
			spec: sampleSpec(nodeId),
		});
		expect(
			await codeOf(() =>
				owner.caller.service.setTriggers({
					id: image.id,
					autoDeploy: true,
					previewsEnabled: false,
				}),
			),
		).toBe("BAD_REQUEST");

		await h.db.db.delete(service).where(eq(service.id, svc.id));
		await owner.caller.gitProvider.delete({ id: gh.id });
		const audit = await owner.caller.audit.list({
			action: "gitProvider.delete",
			resourceId: gh.id,
		});
		expect(audit.items).toHaveLength(1);
	});

	it("refuses a repository on another host than the provider's, so the token cannot be sent elsewhere", async () => {
		const gh = await owner.caller.gitProvider.create(github("host-bound"));
		const gitea = await owner.caller.gitProvider.create({
			name: "host-bound-gitea",
			kind: "gitea",
			baseUrl: "https://git.example.com/",
			token: "gitea-token",
		});
		const project = await owner.caller.project.create({ name: "Host binding" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const gitSpec = (repoUrl: string, gitProviderId: string) =>
			sampleSpec(nodeId, { source: { type: "git", repoUrl, ref: "main", gitProviderId } });

		const evil = gitSpec("https://attacker.example.net/x.git", gh.id);
		expect(
			await codeOf(() =>
				owner.caller.service.create({ environmentId: env.id, name: "evil", spec: evil }),
			),
		).toBe("UNPROCESSABLE_CONTENT");
		const preflight = await owner.caller.service.preflight({ environmentId: env.id, spec: evil });
		expect(preflight.violations.map((v) => v.code)).toContain("GIT_HOST_MISMATCH");
		// A github.com provider does not own a lookalike or a self-hosted host either.
		const lookalike = gitSpec("https://github.com.evil.example/x.git", gh.id);
		expect(
			(await owner.caller.service.preflight({ environmentId: env.id, spec: lookalike })).ok,
		).toBe(false);
		const wrongProvider = gitSpec("https://github.com/acme/x.git", gitea.id);
		expect(
			(await owner.caller.service.preflight({ environmentId: env.id, spec: wrongProvider })).ok,
		).toBe(false);

		const good = await owner.caller.service.create({
			environmentId: env.id,
			name: "good",
			spec: gitSpec("https://github.com/acme/x.git", gh.id),
		});
		expect(await codeOf(() => owner.caller.service.update({ id: good.id, spec: evil }))).toBe(
			"UNPROCESSABLE_CONTENT",
		);
		const hosted = gitSpec("https://git.example.com/acme/x.git", gitea.id);
		expect((await owner.caller.service.preflight({ environmentId: env.id, spec: hosted })).ok).toBe(
			true,
		);
	});

	it("resolveGitToken releases the token only for the provider's own host", async () => {
		const gh = await owner.caller.gitProvider.create(github("resolve-bound", "ghp_bound"));
		await expect(
			resolveGitToken(h.db.db, h.deps.keyring, gh.id, orgId, "https://attacker.example.net/x.git"),
		).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
		const ok = await resolveGitToken(
			h.db.db,
			h.deps.keyring,
			gh.id,
			orgId,
			"https://github.com/acme/x.git",
		);
		expect(ok.token).toBe("ghp_bound");
	});

	it("enforces permissions per role", async () => {
		expect(await codeOf(() => developer.caller.gitProvider.list({}))).toBe("OK");
		expect(await codeOf(() => developer.caller.gitProvider.create(github("nope")))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => developer.caller.gitProvider.delete({ id: "gpr_x" }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => admin.caller.gitProvider.create(github("admin-made")))).toBe("OK");
	});

	it("isolates organizations", async () => {
		const gh = await owner.caller.gitProvider.create(github("isolated"));
		expect((await outsider.caller.gitProvider.list({})).items).toEqual([]);
		for (const call of [
			() => outsider.caller.gitProvider.repositories({ id: gh.id }),
			() => outsider.caller.gitProvider.branches({ id: gh.id, repository: "acme/repo-1" }),
			() => outsider.caller.gitProvider.webhookInfo({ id: gh.id }),
			() => outsider.caller.gitProvider.delete({ id: gh.id }),
			() => outsider.caller.webhook.deliveries({ gitProviderId: gh.id }),
		]) {
			expect(await codeOf(call)).toBe("NOT_FOUND");
		}
	});
});
