import { createPublicKey, createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { githubApp, gitProvider, toEnvelope } from "@wcws/db";
import { pgError } from "@wcws/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { hmacSha256, recordingEngine } from "../../../test/integrations";
import { type SafeRequest, type SafeResponse, setOutboundFetch } from "../../safe-fetch";
import { listRepositories } from "../gitProvider/providers";
import { resolveGitToken, webhookSecretAad } from "../gitProvider/service";
import { setDeployEngine } from "../webhook/engine-port";
import { GITHUB_APP_ROUTES } from "./http";
import { issueState } from "./state";
import {
	appWebhookSecretAad,
	clearInstallationTokens,
	getInstallationToken,
	privateKeyAad,
	signAppJwt,
} from "./token";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const WEBHOOK_SECRET = "whsec_from_github";
const CLIENT_SECRET = "client_secret_from_github";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
/** An installation id that belongs to some other app. */
const FOREIGN_INSTALLATION = "999";

type Fake = {
	calls: { method: string; path: string; authorization: string | undefined }[];
	jwts: string[];
	tokensIssued: number;
	/** When set, access token requests wait for it, so concurrent callers overlap. */
	tokenGate: Promise<void> | null;
};

type FakeGithub = { fetcher: (req: SafeRequest) => Promise<SafeResponse>; state: Fake };

function fakeGithub(): FakeGithub {
	const state: Fake = { calls: [], jwts: [], tokensIssued: 0, tokenGate: null };
	let appCounter = 4000;
	const json = (status: number, body: unknown, headers: SafeResponse["headers"] = {}) => ({
		status,
		headers,
		body: JSON.stringify(body),
	});
	const fetcher = async (req: SafeRequest): Promise<SafeResponse> => {
		const authorization = req.headers?.authorization;
		state.calls.push({ method: req.method ?? "GET", path: req.url.pathname, authorization });
		const { pathname } = req.url;
		if (req.url.host !== "api.github.com") return json(500, { message: "unexpected host" });
		if (pathname.startsWith("/app-manifests/")) {
			if (pathname.includes("badcode")) return json(404, { message: "Not Found" });
			const id = ++appCounter;
			return json(201, {
				id,
				slug: `berth-test-${id}`,
				name: `Berth test ${id}`,
				client_id: `Iv1.client${id}`,
				client_secret: CLIENT_SECRET,
				webhook_secret: WEBHOOK_SECRET,
				pem: privateKey,
				html_url: `https://github.com/apps/berth-test-${id}`,
			});
		}
		if (pathname.startsWith("/app/installations/")) {
			const jwt = authorization?.replace(/^Bearer /, "") ?? "";
			const [header, payload, signature] = jwt.split(".");
			const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
			if (!signature || !verifier.verify(publicKey, Buffer.from(signature, "base64url"))) {
				return json(401, { message: "bad jwt" });
			}
			state.jwts.push(jwt);
			const iss = Number(JSON.parse(Buffer.from(payload ?? "", "base64url").toString()).iss);
			const parts = pathname.split("/");
			const installationId = parts[3] ?? "";
			if (parts[4] === "access_tokens") {
				if (state.tokenGate) await state.tokenGate;
				return json(201, {
					token: `ghs_token_${++state.tokensIssued}`,
					expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
				});
			}
			return json(200, {
				id: Number(installationId),
				app_id: installationId === FOREIGN_INSTALLATION ? 1 : iss,
				account: { login: `acme-${installationId}`, type: "Organization" },
			});
		}
		if (pathname === "/installation/repositories") {
			const page = Number(req.url.searchParams.get("page") ?? "1");
			const repos = [`repo-${page}a`, `repo-${page}b`].map((name) => ({
				full_name: `acme/${name}`,
				clone_url: `https://github.com/acme/${name}.git`,
				default_branch: "main",
				private: true,
			}));
			return json(
				200,
				{ total_count: 4, repositories: repos },
				page < 2 ? { link: '<https://next>; rel="next"' } : {},
			);
		}
		return json(404, { message: "not found" });
	};
	return { fetcher, state };
}

describe("github app", () => {
	let h: Harness;
	let owner: Actor;
	let second: Actor;
	let admin: Actor;
	let developer: Actor;
	let orgId: string;
	let nodeId: string;
	let fake: FakeGithub;
	let rec = recordingEngine();

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Apps");
		owner = await h.addUser(orgId, "owner");
		second = await h.addUser(orgId, "owner", "second");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		nodeId = await h.addNode(orgId);
		fake = fakeGithub();
		setOutboundFetch(fake.fetcher);
	});
	afterAll(async () => {
		setDeployEngine(null);
		setOutboundFetch(null);
		await h.close();
	});
	beforeEach(() => {
		clearInstallationTokens();
		fake.state.calls.length = 0;
		fake.state.jwts.length = 0;
		fake.state.tokenGate = null;
		rec = recordingEngine();
		setDeployEngine(rec.engine);
	});

	const get = (path: string, cookie?: string) =>
		h.app.request(path, { headers: cookie ? { cookie } : {} });
	const location = (res: Response): URL => new URL(res.headers.get("location") ?? "");
	const outcome = (res: Response) => {
		const url = location(res);
		return {
			status: res.status,
			origin: url.origin,
			path: url.pathname,
			githubApp: url.searchParams.get("githubApp"),
			reason: url.searchParams.get("reason"),
			provider: url.searchParams.get("provider"),
		};
	};

	/** Runs the create-app leg and returns the stored app plus the install state GitHub would echo back. */
	async function createApp(
		actor: Actor,
	): Promise<{ appRowId: string; installState: string; slug: string }> {
		const start = await actor.caller.githubApp.startManifest({});
		const res = await get(
			`/api/github-app/callback?code=abc123&state=${encodeURIComponent(start.state)}`,
			actor.cookie,
		);
		expect(res.status).toBe(302);
		const next = location(res);
		expect(next.origin + next.pathname.replace(/berth-test-\d+/, "SLUG")).toBe(
			"https://github.com/apps/SLUG/installations/new",
		);
		const rows = await h.db.db.select().from(githubApp).where(eq(githubApp.organizationId, orgId));
		const row = rows.find((r) => next.pathname.includes(r.slug));
		if (!row) throw new Error("app row missing");
		return { appRowId: row.id, installState: next.searchParams.get("state") ?? "", slug: row.slug };
	}

	const install = (
		actor: Actor,
		installState: string,
		installationId: string,
		action = "install",
	) =>
		get(
			`/api/github-app/installed?installation_id=${installationId}&setup_action=${action}&state=${encodeURIComponent(installState)}`,
			actor.cookie,
		);

	describe("manifest start", () => {
		it("returns the form target, a manifest pointing at this server, and a state", async () => {
			const start = await owner.caller.githubApp.startManifest({});
			expect(start.postUrl).toBe("https://github.com/settings/apps/new");
			const manifest = JSON.parse(start.manifest);
			expect(manifest).toMatchObject({
				url: "http://localhost:4100",
				redirect_url: "http://localhost:4100/api/github-app/callback",
				setup_url: "http://localhost:4100/api/github-app/installed",
				setup_on_update: true,
				public: false,
				default_permissions: { contents: "read", metadata: "read", pull_requests: "read" },
				default_events: ["push", "pull_request"],
			});
			expect(manifest.name).toBe("Berth localhost");
			expect(manifest.hook_attributes).toMatchObject({ active: true });
			expect(manifest.hook_attributes.url).toMatch(
				/^http:\/\/localhost:4100\/hooks\/github-app\/gha_[a-z0-9]+$/,
			);
			expect(start.state.length).toBeGreaterThan(40);
		});

		it("targets an organization when a login is given and rejects odd logins", async () => {
			const start = await owner.caller.githubApp.startManifest({ organization: "acme-inc" });
			expect(start.postUrl).toBe("https://github.com/organizations/acme-inc/settings/apps/new");
			for (const organization of ["../x", "a b", "-lead", "x".repeat(40), "a/b"]) {
				expect(await codeOf(() => owner.caller.githubApp.startManifest({ organization }))).toBe(
					"BAD_REQUEST",
				);
			}
		});

		it("needs the permission to create git providers", async () => {
			expect(await codeOf(() => developer.caller.githubApp.startManifest({}))).toBe("FORBIDDEN");
			expect(await codeOf(() => developer.caller.githubApp.list())).toBe("OK");
			expect(await codeOf(() => h.anon.githubApp.startManifest({}))).toBe("UNAUTHORIZED");
		});
	});

	describe("callback and install", () => {
		it("stores the app sealed, installs it, and creates one app-mode provider", async () => {
			const { appRowId, installState, slug } = await createApp(owner);
			const [stored] = await h.db.db.select().from(githubApp).where(eq(githubApp.id, appRowId));
			if (!stored) throw new Error("missing");
			expect(stored.privateKey.startsWith("wenv1.")).toBe(true);
			expect(h.deps.keyring.decrypt(stored.privateKey, privateKeyAad(appRowId))).toBe(privateKey);
			expect(h.deps.keyring.decrypt(stored.webhookSecret, appWebhookSecretAad(appRowId))).toBe(
				WEBHOOK_SECRET,
			);
			expect(() =>
				h.deps.keyring.decrypt(stored.privateKey, appWebhookSecretAad(appRowId)),
			).toThrow();
			expect(stored).toMatchObject({ organizationId: orgId, slug, createdBy: owner.userId });

			const res = await install(owner, installState, "1001");
			expect(outcome(res)).toMatchObject({
				status: 302,
				origin: "http://localhost:4100",
				path: "/settings/git-providers",
				githubApp: "installed",
			});
			const providerId = outcome(res).provider ?? "";
			const [row] = await h.db.db.select().from(gitProvider).where(eq(gitProvider.id, providerId));
			expect(row).toMatchObject({
				kind: "github",
				name: "acme-1001",
				token: null,
				githubAppId: appRowId,
				installationId: "1001",
			});
			// The provider keeps its own copy of the app's secret under its own AAD.
			expect(h.deps.keyring.decrypt(row?.webhookSecret ?? "", webhookSecretAad(providerId))).toBe(
				WEBHOOK_SECRET,
			);
			// The installation was checked with an app JWT.
			expect(fake.state.jwts.length).toBeGreaterThan(0);

			const listed = await owner.caller.gitProvider.list({ limit: 100 });
			const dto = listed.items.find((p) => p.id === providerId);
			expect(dto).toMatchObject({ authMode: "app", appName: stored.name, kind: "github" });
			expect(JSON.stringify(listed)).not.toContain("wenv1.");
			const apps = await owner.caller.githubApp.list();
			expect(JSON.stringify(apps)).not.toMatch(/wenv1|BEGIN|whsec|client_secret/);
			expect(apps.items.find((a) => a.id === appRowId)).toMatchObject({ slug, name: stored.name });

			const audits = JSON.stringify([
				...(await owner.caller.audit.list({ action: "githubApp.create" })).items,
				...(await owner.caller.audit.list({ action: "githubApp.install" })).items,
			]);
			expect(audits).toContain(appRowId);
			expect(audits).not.toMatch(/BEGIN|whsec|client_secret|wenv1/);
		});

		it("does not duplicate a known installation on update, with or without state", async () => {
			const { appRowId, installState } = await createApp(owner);
			const first = outcome(await install(owner, installState, "1002"));
			expect(first.githubApp).toBe("installed");
			const again = await owner.caller.githubApp.installUrl({ githubAppId: appRowId });
			const stateAgain = new URL(again.url).searchParams.get("state") ?? "";
			const updated = outcome(await install(owner, stateAgain, "1002", "update"));
			expect(updated).toMatchObject({ githubApp: "updated", provider: first.provider });
			const noState = outcome(
				await get(
					"/api/github-app/installed?installation_id=1002&setup_action=update",
					owner.cookie,
				),
			);
			expect(noState).toMatchObject({ githubApp: "updated", provider: first.provider });
			const rows = await h.db.db
				.select()
				.from(gitProvider)
				.where(eq(gitProvider.githubAppId, appRowId));
			expect(rows).toHaveLength(1);
		});

		it("reuses an existing app for a second account through installUrl", async () => {
			const { appRowId, installState, slug } = await createApp(owner);
			await install(owner, installState, "1003");
			const { url } = await owner.caller.githubApp.installUrl({ githubAppId: appRowId });
			const parsed = new URL(url);
			expect(`${parsed.origin}${parsed.pathname}`).toBe(
				`https://github.com/apps/${slug}/installations/new`,
			);
			const res = await install(owner, parsed.searchParams.get("state") ?? "", "1004");
			expect(outcome(res).githubApp).toBe("installed");
			const rows = await h.db.db
				.select()
				.from(gitProvider)
				.where(eq(gitProvider.githubAppId, appRowId));
			expect(rows.map((r) => r.installationId).sort()).toEqual(["1003", "1004"]);
			expect(
				await codeOf(() => owner.caller.githubApp.installUrl({ githubAppId: "gha_nope" })),
			).toBe("NOT_FOUND");
		});

		it("rejects garbage, reused, expired and wrong-step state", async () => {
			const bad = outcome(
				await get("/api/github-app/callback?code=abc&state=garbage", owner.cookie),
			);
			expect(bad).toMatchObject({ githubApp: "error", reason: "expired" });
			const missing = outcome(await get("/api/github-app/callback?code=abc", owner.cookie));
			expect(missing.reason).toBe("expired");

			const start = await owner.caller.githubApp.startManifest({});
			const asInstall = outcome(await install(owner, start.state, "1005"));
			expect(asInstall.reason).toBe("expired");

			const old = issueState(
				h.deps.keyring,
				{
					purpose: "manifest",
					organizationId: orgId,
					userId: owner.userId,
					githubAppId: "gha_old",
				},
				Date.now() - 16 * 60 * 1000,
			);
			expect(
				outcome(await get(`/api/github-app/callback?code=abc&state=${old}`, owner.cookie)).reason,
			).toBe("expired");

			const url = `/api/github-app/callback?code=abc123&state=${encodeURIComponent(start.state)}`;
			expect((await get(url, owner.cookie)).status).toBe(302);
			expect(location(await get(url, owner.cookie)).searchParams.get("reason")).toBe("expired");
			const apps = await h.db.db.select().from(githubApp).where(eq(githubApp.id, "gha_old"));
			expect(apps).toHaveLength(0);
		});

		it("requires the same signed-in user and the permission", async () => {
			const start = await owner.caller.githubApp.startManifest({});
			const path = `/api/github-app/callback?code=abc123&state=${encodeURIComponent(start.state)}`;
			// Arriving from github.com without the strict session cookie: one bounce through this site, then the real answer.
			const bounced = await get(path);
			expect(bounced.status).toBe(200);
			const html = await bounced.text();
			expect(html).toContain('http-equiv="refresh"');
			expect(html).toContain("_b=1");
			expect(html).not.toContain("<script");
			expect(outcome(await get(`${path}&_b=1`)).reason).toBe("signin");
			expect(outcome(await get(path, developer.cookie)).reason).toBe("forbidden");
			// Another owner of the same organization cannot finish someone else's flow.
			expect(outcome(await get(path, second.cookie)).reason).toBe("forbidden");
			const apps = await h.db.db
				.select()
				.from(githubApp)
				.where(eq(githubApp.organizationId, orgId));
			expect(apps.every((a) => a.createdBy !== second.userId)).toBe(true);
		});

		it("refuses an installation that belongs to another app and a code GitHub rejects", async () => {
			const { installState } = await createApp(owner);
			expect(outcome(await install(owner, installState, FOREIGN_INSTALLATION)).reason).toBe(
				"unknown",
			);

			const start = await owner.caller.githubApp.startManifest({});
			const res = await get(
				`/api/github-app/callback?code=badcode&state=${encodeURIComponent(start.state)}`,
				owner.cookie,
			);
			expect(outcome(res)).toMatchObject({ githubApp: "error", reason: "github" });

			const again = await createApp(owner);
			for (const id of ["abc", "", "12345678901234567890123"]) {
				const { url } = await owner.caller.githubApp.installUrl({ githubAppId: again.appRowId });
				const state = new URL(url).searchParams.get("state") ?? "";
				expect(outcome(await install(owner, state, id)).reason).toBe("unknown");
			}
		});

		it("only ever redirects to this server or github.com", async () => {
			const { installState } = await createApp(owner);
			const res = await install(owner, installState, "1006");
			expect(["http://localhost:4100", "https://github.com"]).toContain(location(res).origin);
			expect(
				outcome(await get("/api/github-app/installed?installation_id=1&state=x", owner.cookie))
					.origin,
			).toBe("http://localhost:4100");
		});

		it("mounts every registered route", () => {
			const mounted = h.app.routes.map((r) => `${r.method} ${r.path}`);
			for (const route of GITHUB_APP_ROUTES) {
				expect(mounted, route.path).toContain(`${route.method} ${route.path}`);
			}
		});
	});

	describe("tokens", () => {
		it("signs an RS256 app JWT with iat 60 seconds back, a nine minute lifetime and the app id as issuer", () => {
			const now = 1_800_000_000_000;
			const jwt = signAppJwt("4242", privateKey, now);
			const [header, payload, signature] = jwt.split(".");
			expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toEqual({
				alg: "RS256",
				typ: "JWT",
			});
			const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString());
			expect(claims).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 9 * 60, iss: "4242" });
			const ok = createVerify("RSA-SHA256")
				.update(`${header}.${payload}`)
				.verify(createPublicKey(publicKey), Buffer.from(signature ?? "", "base64url"));
			expect(ok).toBe(true);
		});

		const input = (providerId: string) => ({
			providerId,
			appId: "4242",
			installationId: "77",
			privateKeyPem: privateKey,
		});

		it("caches an installation token until five minutes before expiry", async () => {
			const now = Date.now();
			const a = await getInstallationToken(input("gpr_cache"), now);
			const b = await getInstallationToken(input("gpr_cache"), now + 30 * 60 * 1000);
			expect(b).toBe(a);
			expect(fake.state.tokensIssued).toBeGreaterThan(0);
			const before = fake.state.tokensIssued;
			const c = await getInstallationToken(input("gpr_cache"), now + 56 * 60 * 1000);
			expect(c).not.toBe(a);
			expect(fake.state.tokensIssued).toBe(before + 1);
			const other = await getInstallationToken(input("gpr_cache_other"), now);
			expect(other).not.toBe(c);
		});

		it("shares one request between concurrent callers", async () => {
			const gate = Promise.withResolvers<void>();
			fake.state.tokenGate = gate.promise;
			const before = fake.state.tokensIssued;
			const pending = Array.from({ length: 6 }, () => getInstallationToken(input("gpr_flight")));
			gate.resolve();
			const tokens = await Promise.all(pending);
			expect(new Set(tokens).size).toBe(1);
			expect(fake.state.tokensIssued).toBe(before + 1);
		});

		it("never logs or returns the token through the dto", async () => {
			const { installState } = await createApp(owner);
			const res = await install(owner, installState, "1007");
			const id = outcome(res).provider ?? "";
			const creds = await resolveGitToken(h.db.db, h.deps.keyring, id, orgId);
			expect(JSON.stringify(await owner.caller.gitProvider.list({ limit: 100 }))).not.toContain(
				creds.token,
			);
		});
	});

	describe("provider behaviour", () => {
		let providerId: string;

		beforeAll(async () => {
			const { installState } = await createApp(owner);
			providerId = outcome(await install(owner, installState, "2001")).provider ?? "";
		});

		it("resolveGitToken releases an installation token for the provider's own host only", async () => {
			const creds = await resolveGitToken(
				h.db.db,
				h.deps.keyring,
				providerId,
				orgId,
				"https://github.com/acme/web.git",
			);
			expect(creds).toMatchObject({
				kind: "github",
				baseUrl: null,
				username: "x-access-token",
				authMode: "app",
			});
			expect(creds.token).toMatch(/^ghs_token_\d+$/);
			await expect(
				resolveGitToken(h.db.db, h.deps.keyring, providerId, orgId, "https://evil.example/x.git"),
			).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
			await expect(
				resolveGitToken(h.db.db, h.deps.keyring, providerId, await h.createOrg("Else"), undefined),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		});

		it("lists repositories through the installation, paginated", async () => {
			const first = await owner.caller.gitProvider.repositories({ id: providerId, limit: 2 });
			expect(first.items.map((r) => r.fullName)).toEqual(["acme/repo-1a", "acme/repo-1b"]);
			expect(first.nextCursor).not.toBeNull();
			const second2 = await owner.caller.gitProvider.repositories({
				id: providerId,
				limit: 2,
				cursor: first.nextCursor ?? "",
			});
			expect(second2.items[0]?.fullName).toBe("acme/repo-2a");
			expect(second2.nextCursor).toBeNull();
			const call = fake.state.calls.find((c) => c.path === "/installation/repositories");
			expect(call?.authorization).toMatch(/^Bearer ghs_token_\d+$/);
			expect(fake.state.calls.some((c) => c.path === "/user/repos")).toBe(false);
		});

		it("lists through the installation only when the credentials are app credentials", async () => {
			const page = await listRepositories(
				{ kind: "github", baseUrl: null, username: null, token: "ghs_x", authMode: "app" },
				1,
				2,
			);
			expect(page.hasMore).toBe(true);
		});

		it("has nothing to copy for webhooks, and deleting keeps the app", async () => {
			expect(await codeOf(() => owner.caller.gitProvider.webhookInfo({ id: providerId }))).toBe(
				"BAD_REQUEST",
			);
			const { installState, appRowId } = await createApp(owner);
			const removable = outcome(await install(owner, installState, "2002")).provider ?? "";
			await owner.caller.gitProvider.delete({ id: removable });
			expect(
				await h.db.db.select().from(gitProvider).where(eq(gitProvider.id, removable)),
			).toHaveLength(0);
			expect(await h.db.db.select().from(githubApp).where(eq(githubApp.id, appRowId))).toHaveLength(
				1,
			);
			const audit = await owner.caller.audit.list({
				action: "gitProvider.delete",
				resourceId: removable,
			});
			expect(audit.items).toHaveLength(1);
			expect(JSON.stringify(audit.items)).toContain('"authMode":"app"');
		});

		it("enforces the one-of-two credential rule in the database", async () => {
			const [app] = await h.db.db
				.select()
				.from(githubApp)
				.where(eq(githubApp.organizationId, orgId));
			const hook = toEnvelope(h.deps.keyring.encrypt("s", "x"));
			const base = {
				organizationId: orgId,
				kind: "github",
				webhookSecret: hook,
			};
			const insert = (extra: Record<string, unknown>) =>
				pgError(
					h.db.db.insert(gitProvider).values({
						id: `gpr_chk${randomUUID().slice(0, 8)}`,
						name: `chk-${randomUUID()}`,
						...base,
						...extra,
					}),
				);
			expect(await insert({})).toContain("git_provider_auth_chk");
			expect(await insert({ token: hook, githubAppId: app?.id, installationId: "5" })).toContain(
				"git_provider_auth_chk",
			);
			expect(await insert({ githubAppId: app?.id })).toContain("git_provider_auth_chk");
			expect(await insert({ token: hook })).toBe("no error");
			expect(await insert({ githubAppId: app?.id, installationId: "424242" })).toBe("no error");
		});
	});

	describe("webhooks", () => {
		let appRowId: string;
		const installationId = "3001";
		let providerId: string;
		let serviceId: string;

		const body = (over: Record<string, unknown> = {}) =>
			JSON.stringify({
				ref: "refs/heads/main",
				after: SHA,
				repository: {
					clone_url: "https://github.com/acme/web.git",
					html_url: "https://github.com/acme/web",
					full_name: "acme/web",
				},
				installation: { id: Number(installationId) },
				nonce: randomUUID(),
				...over,
			});
		const deliver = (
			appId: string,
			payload: string,
			over: { event?: string; secret?: string; signature?: string | null } = {},
		) =>
			h.app.request(`/hooks/github-app/${appId}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-github-event": over.event ?? "push",
					"x-github-delivery": randomUUID(),
					...(over.signature === null
						? {}
						: {
								"x-hub-signature-256":
									over.signature ?? `sha256=${hmacSha256(over.secret ?? WEBHOOK_SECRET, payload)}`,
							}),
				},
				body: payload,
			});

		beforeAll(async () => {
			const created = await createApp(owner);
			appRowId = created.appRowId;
			providerId =
				outcome(await install(owner, created.installState, installationId)).provider ?? "";
			const project = await owner.caller.project.create({ name: "App project" });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
			const svc = await owner.caller.service.create({
				environmentId: env.id,
				name: "app-web",
				spec: sampleSpec(nodeId, {
					source: {
						type: "git",
						repoUrl: "https://github.com/acme/web.git",
						ref: "main",
						gitProviderId: providerId,
					},
				}),
			});
			serviceId = svc.id;
			await owner.caller.service.setTriggers({
				id: svc.id,
				autoDeploy: true,
				previewsEnabled: false,
			});
		});

		it("runs the shared pipeline: verified push reaches handleEvent and deploys the service", async () => {
			const payload = body();
			const res = await deliver(appRowId, payload);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ status: "processed", triggered: 1 });
			expect(rec.calls).toHaveLength(1);
			expect(rec.calls[0]).toMatchObject({
				op: "deploy",
				serviceId,
				trigger: { type: "webhook", providerId, commit: SHA },
			});
			const deliveries = await owner.caller.webhook.deliveries({ gitProviderId: providerId });
			expect(deliveries.items[0]).toMatchObject({ event: "push", status: "processed" });
		});

		it("treats a replayed delivery as a no-op", async () => {
			const payload = body();
			const headers = {
				"content-type": "application/json",
				"x-github-event": "push",
				"x-github-delivery": randomUUID(),
				"x-hub-signature-256": `sha256=${hmacSha256(WEBHOOK_SECRET, payload)}`,
			};
			const send = () =>
				h.app.request(`/hooks/github-app/${appRowId}`, { method: "POST", headers, body: payload });
			expect((await (await send()).json()) as unknown).toMatchObject({ status: "processed" });
			expect((await (await send()).json()) as unknown).toEqual({ status: "duplicate" });
			expect(rec.calls).toHaveLength(1);
		});

		it("rejects a bad, missing or wrong-secret signature and unknown apps the same way", async () => {
			const payload = body();
			const bad = await deliver(appRowId, payload, { signature: "sha256=00" });
			const missing = await deliver(appRowId, payload, { signature: null });
			const wrong = await deliver(appRowId, payload, { secret: "other-secret" });
			const unknownApp = await deliver("gha_unknown", payload);
			const providerSecretOnly = await deliver(appRowId, payload, { secret: "wcws-decoy" });
			for (const res of [bad, missing, wrong, unknownApp, providerSecretOnly]) {
				expect(res.status).toBe(401);
				expect(await res.json()).toEqual({ error: "Unauthorized" });
			}
			expect(rec.calls).toHaveLength(0);
		});

		it("answers 202 for an unknown installation without recording anything", async () => {
			const before = (await owner.caller.webhook.deliveries({ gitProviderId: providerId })).items
				.length;
			const res = await deliver(appRowId, body({ installation: { id: 123456789 } }));
			expect(res.status).toBe(202);
			expect(await res.json()).toEqual({ status: "ignored" });
			const noInstallation = await deliver(appRowId, JSON.stringify({ zen: "hi" }), {
				event: "ping",
			});
			expect(noInstallation.status).toBe(202);
			expect(
				(await owner.caller.webhook.deliveries({ gitProviderId: providerId })).items.length,
			).toBe(before);
			expect(rec.calls).toHaveLength(0);
		});

		it("ignores installation lifecycle events, even for a known installation", async () => {
			for (const event of ["installation", "installation_repositories"]) {
				const res = await deliver(appRowId, body({ action: "created" }), { event });
				expect(res.status).toBe(202);
			}
			expect(rec.calls).toHaveLength(0);
		});

		it("does not accept the app address for the provider route or the reverse", async () => {
			const payload = body();
			const sig = `sha256=${hmacSha256(WEBHOOK_SECRET, payload)}`;
			const viaProvider = await h.app.request(`/hooks/git/${appRowId}`, {
				method: "POST",
				headers: { "x-github-event": "push", "x-hub-signature-256": sig },
				body: payload,
			});
			expect(viaProvider.status).toBe(401);
			const viaApp = await deliver(providerId, payload);
			expect(viaApp.status).toBe(401);
		});

		it("also accepts deliveries on the provider route with the copied secret", async () => {
			const payload = body();
			const res = await h.app.request(`/hooks/git/${providerId}`, {
				method: "POST",
				headers: {
					"x-github-event": "push",
					"x-github-delivery": randomUUID(),
					"x-hub-signature-256": `sha256=${hmacSha256(WEBHOOK_SECRET, payload)}`,
				},
				body: payload,
			});
			expect(res.status).toBe(200);
		});
	});

	describe("access", () => {
		it("scopes apps to the organization", async () => {
			const outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
			expect((await outsider.caller.githubApp.list()).items).toEqual([]);
			const [app] = await h.db.db
				.select()
				.from(githubApp)
				.where(eq(githubApp.organizationId, orgId));
			expect(
				await codeOf(() => outsider.caller.githubApp.installUrl({ githubAppId: app?.id ?? "" })),
			).toBe("NOT_FOUND");
			expect((await admin.caller.githubApp.list()).items.length).toBeGreaterThan(0);
		});
	});
});
