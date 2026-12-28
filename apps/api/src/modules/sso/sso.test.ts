import { auditLog, member, ssoIdentity, ssoLogin, ssoProvider, user } from "@wcws/db";
import { newId, permissionsForBuiltinRole } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	type Actor,
	BASE_URL,
	codeOf,
	createHarness,
	type Harness,
	PASSWORD,
} from "../../../test/harness";
import { clearOidcCaches } from "./oidc";
import { asSsoSession, clientSecretAad } from "./service";
import { type FakeOidc, type MintOptions, startFakeOidc, type TokenClaims } from "./testing";

type Begun = { url: string; state: string; binder: string };

describe("single sign-on", () => {
	let h: Harness;
	let fake: FakeOidc;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let providerId: string;
	let counter = 0;

	beforeAll(async () => {
		h = await createHarness({ WCWS_TRUST_PROXY: "true" });
		fake = await startFakeOidc();
		orgId = await h.createOrg("Sso");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		await setPolicy({ allowPrivateSsoProviders: true });
		providerId = (await createProvider()).id;
	});
	afterAll(async () => {
		await fake.close();
		await h.close();
	});
	beforeEach(() => {
		clearOidcCaches();
		fake.requests.length = 0;
	});

	// Every request comes from a fresh address, so the per-address limits of the HTTP layer never get in the way.
	let address = 0;
	const request = (path: string, init: RequestInit = {}) => {
		address++;
		const headers = new Headers(init.headers);
		headers.set(
			"x-forwarded-for",
			`10.${(address >> 16) & 255}.${(address >> 8) & 255}.${address & 255}`,
		);
		return h.app.request(path, { ...init, headers });
	};
	const setPolicy = async (patch: Record<string, unknown>) =>
		owner.caller.settings.update({ ...(await owner.caller.settings.get()), ...patch });
	const providerInput = (over: Record<string, unknown> = {}) => ({
		name: `Corp ${++counter}`,
		issuer: fake.issuer,
		clientId: fake.clientId,
		clientSecret: fake.clientSecret,
		allowedDomains: ["corp.example"],
		defaultRole: "developer",
		roleMappings: [{ group: "platform-admins", role: "admin" }],
		...over,
	});
	const createProvider = (over: Record<string, unknown> = {}) =>
		owner.caller.sso.create(providerInput(over));
	const person = () => {
		const n = ++counter;
		return { sub: `subject-${n}`, email: `person${n}@corp.example` };
	};

	const begin = async (id = providerId, query = "", cookie = ""): Promise<Begun> => {
		const res = await request(`/api/auth/sso/start?provider=${id}${query}`, {
			headers: cookie ? { cookie } : {},
		});
		expect(res.status).toBe(302);
		const url = res.headers.get("location") ?? "";
		const binder =
			/wcws\.sso_binder=([^;]+)/.exec(res.headers.getSetCookie().join("\n"))?.[1] ?? "";
		return { url, state: new URL(url).searchParams.get("state") ?? "", binder };
	};
	const callback = (query: Record<string, string>, binder: string | null, cookie = "") =>
		request(`/api/auth/sso/callback?${new URLSearchParams(query)}`, {
			headers: {
				cookie: [binder === null ? "" : `wcws.sso_binder=${binder}`, cookie]
					.filter(Boolean)
					.join("; "),
			},
		});
	/** Run a whole login: the provider approves `claims`, the browser comes back. */
	const login = async (
		claims: TokenClaims = {},
		options: MintOptions = {},
		tweak: { state?: string; binder?: string | null; begun?: Begun; cookie?: string } = {},
	) => {
		const begun = tweak.begun ?? (await begin());
		const code = fake.approve(begun.url, claims, options);
		return callback(
			{ code, state: tweak.state ?? begun.state },
			tweak.binder === undefined ? begun.binder : tweak.binder,
			tweak.cookie,
		);
	};
	const where = (res: Response) => res.headers.get("location") ?? "";
	const failure = (res: Response) => new URL(where(res), BASE_URL).searchParams.get("sso_error");
	const hasSession = (res: Response) =>
		res.headers
			.getSetCookie()
			.some((c) => c.startsWith("wcws.session_token=") && !c.startsWith("wcws.session_token=;"));
	const failedAudit = async (reason: string) =>
		(
			await h.db.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "auth.login_failed"))
				.orderBy(desc(auditLog.seq))
		).filter((r) => r.metadata.method === "sso" && r.metadata.reason === reason);

	describe("provider administration", () => {
		it("lists names only to the public, and never a disabled provider", async () => {
			const disabled = await createProvider({ enabled: false });
			const res = await h.anon.sso.providers();
			expect(res.providers.map((p) => p.name)).toContain(
				(await owner.caller.sso.list()).items[0]?.name,
			);
			expect(res.providers.map((p) => p.id)).not.toContain(disabled.id);
			for (const p of res.providers) expect(Object.keys(p).sort()).toEqual(["id", "name"]);
			expect(JSON.stringify(res)).not.toContain(fake.clientId);
			expect(JSON.stringify(res)).not.toContain(fake.issuer);
		});

		it("rate limits the public listing", async () => {
			const limited = h.callerWith({ "x-forwarded-for": "198.51.100.9" });
			let code = "OK";
			for (let i = 0; i < 70 && code === "OK"; i++)
				code = await codeOf(() => limited.sso.providers());
			expect(code).toBe("TOO_MANY_REQUESTS");
		});

		it("stores the client secret as an envelope bound to the row and never returns it", async () => {
			const created = await createProvider();
			expect(JSON.stringify(created)).not.toContain(fake.clientSecret);
			expect(created).toMatchObject({ hasSecret: true, tokenHost: fake.host });
			const row = (
				await h.db.db.select().from(ssoProvider).where(eq(ssoProvider.id, created.id))
			)[0];
			expect(row?.clientSecret.startsWith("wenv1.")).toBe(true);
			expect(row?.clientSecret).not.toContain(fake.clientSecret);
			expect(h.deps.keyring.decrypt(row?.clientSecret ?? "", clientSecretAad(created.id))).toBe(
				fake.clientSecret,
			);
			expect(() =>
				h.deps.keyring.decrypt(row?.clientSecret ?? "", clientSecretAad("sso_other")),
			).toThrow();
			const listed = JSON.stringify(await owner.caller.sso.list());
			expect(listed).not.toContain(fake.clientSecret);
			expect(listed).not.toContain("wenv1.");
		});

		it("refuses owner as a default or mapped role, an unknown role, and an empty domain list", async () => {
			expect(await codeOf(() => createProvider({ defaultRole: "owner" }))).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => createProvider({ roleMappings: [{ group: "g", role: "owner" }] })),
			).toBe("BAD_REQUEST");
			expect(await codeOf(() => createProvider({ defaultRole: "rol_missing" }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => createProvider({ allowedDomains: [] }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => createProvider({ allowedDomains: ["*"] }))).toBe("BAD_REQUEST");
		});

		it("accepts a custom role of the organization and refuses one of another organization", async () => {
			const own = await h.addCustomRole(orgId, ["project:read"]);
			const foreign = await h.addCustomRole(outsider.orgId, ["project:read"]);
			expect(await codeOf(() => createProvider({ defaultRole: own }))).toBe("OK");
			expect(await codeOf(() => createProvider({ defaultRole: foreign }))).toBe("BAD_REQUEST");
		});

		it("refuses a provider whose discovery document states another issuer", async () => {
			const original = fake.metadata.issuer;
			fake.metadata.issuer = "https://evil.example";
			try {
				expect(await codeOf(() => createProvider())).toBe("BAD_REQUEST");
			} finally {
				fake.metadata.issuer = original;
			}
		});

		it("refuses a private provider until the organization opts in", async () => {
			await setPolicy({ allowPrivateSsoProviders: false });
			try {
				expect(await codeOf(() => createProvider())).toBe("BAD_REQUEST");
			} finally {
				await setPolicy({ allowPrivateSsoProviders: true });
			}
		});

		it("tests discovery for a saved provider and for an issuer that is not saved yet", async () => {
			const saved = await owner.caller.sso.test({ id: providerId });
			expect(saved).toMatchObject({ ok: true, tokenHost: fake.host, signingKeys: 2 });
			expect(
				(await owner.caller.sso.list()).items.find((p) => p.id === providerId)?.lastTest,
			).toMatchObject({ ok: true });
			expect(await owner.caller.sso.test({ issuer: fake.issuer })).toMatchObject({ ok: true });
			expect(await owner.caller.sso.test({ issuer: "https://127.0.0.1:1" })).toMatchObject({
				ok: false,
			});
			expect(await codeOf(() => owner.caller.sso.test({}))).toBe("BAD_REQUEST");
		});

		it("flags a token endpoint that moved to another host and re-pins only when approved", async () => {
			const own = await createProvider();
			const original = fake.metadata.token_endpoint;
			fake.metadata.token_endpoint = "http://127.0.0.2:9/token";
			try {
				clearOidcCaches();
				const result = await owner.caller.sso.test({ id: own.id });
				expect(result.ok).toBe(false);
				expect(result.message).toContain("127.0.0.2:9");
				expect((await owner.caller.sso.update({ id: own.id, name: "renamed" })).tokenHost).toBe(
					fake.host,
				);
				expect((await owner.caller.sso.update({ id: own.id, repin: true })).tokenHost).toBe(
					"127.0.0.2:9",
				);
			} finally {
				fake.metadata.token_endpoint = original;
				clearOidcCaches();
			}
		});

		it("needs the secret again when the issuer or client id changes", async () => {
			const own = await createProvider();
			expect(await codeOf(() => owner.caller.sso.update({ id: own.id, clientId: "other" }))).toBe(
				"BAD_REQUEST",
			);
			expect(
				await codeOf(() =>
					owner.caller.sso.update({
						id: own.id,
						clientId: "other",
						clientSecret: fake.clientSecret,
					}),
				),
			).toBe("OK");
		});

		it("keeps the stored values for fields a PATCH leaves out", async () => {
			const own = await createProvider({ scopes: ["openid", "email"], groupsClaim: "roles" });
			const updated = await owner.caller.sso.update({ id: own.id, name: `${own.name} v2` });
			expect(updated).toMatchObject({
				scopes: ["openid", "email"],
				groupsClaim: "roles",
				enabled: true,
			});
		});

		it("is closed to developers and viewers, open to admins, and isolated per organization", async () => {
			for (const actor of [developer, viewer]) {
				expect(await codeOf(() => actor.caller.sso.list())).toBe("FORBIDDEN");
				expect(await codeOf(() => actor.caller.sso.create(providerInput()))).toBe("FORBIDDEN");
				expect(await codeOf(() => actor.caller.sso.setEnforce({ enforce: false }))).toBe(
					"FORBIDDEN",
				);
			}
			expect(await codeOf(() => admin.caller.sso.list())).toBe("OK");
			expect(
				await codeOf(() => outsider.caller.sso.update({ id: providerId, name: "taken" })),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => outsider.caller.sso.delete({ id: providerId }))).toBe("NOT_FOUND");
			expect(await codeOf(() => outsider.caller.sso.test({ id: providerId }))).toBe("NOT_FOUND");
			expect((await outsider.caller.sso.list()).items).toHaveLength(0);
		});

		it("audits creation, update, test and deletion", async () => {
			const own = await createProvider();
			await owner.caller.sso.update({ id: own.id, name: `${own.name} audited` });
			await owner.caller.sso.test({ id: own.id });
			await owner.caller.sso.delete({ id: own.id });
			const actions = (
				await h.db.db.select().from(auditLog).where(eq(auditLog.resourceId, own.id))
			).map((r) => r.action);
			expect(actions).toEqual(
				expect.arrayContaining([
					"sso.provider_create",
					"sso.provider_update",
					"sso.provider_test",
					"sso.provider_delete",
				]),
			);
			const all = JSON.stringify(
				await h.db.db.select().from(auditLog).where(eq(auditLog.resourceId, own.id)),
			);
			expect(all).not.toContain(fake.clientSecret);
		});
	});

	describe("the sign-in flow", () => {
		it("provisions a new member with the default role, sets a session and audits it", async () => {
			const p = person();
			const res = await login({ sub: p.sub, email: p.email });
			expect(res.status).toBe(302);
			expect(where(res)).toBe("/");
			expect(hasSession(res)).toBe(true);
			const account = (await h.db.db.select().from(user).where(eq(user.email, p.email)))[0];
			expect(account?.emailVerified).toBe(true);
			const cookie = res.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			const me = await h.callerWith({ cookie }).me.get();
			expect(me.user.email).toBe(p.email);
			expect(me.orgs.find((o) => o.id === orgId)?.role).toBe("developer");
			const actions = (
				await h.db.db
					.select()
					.from(auditLog)
					.where(eq(auditLog.actorId, account?.id ?? "x"))
			).map((r) => r.action);
			expect(actions).toEqual(expect.arrayContaining(["auth.login", "auth.sso_provisioned"]));
			// The client secret went to the token endpoint, once, as HTTP basic and nowhere else.
			const token = fake.requests.filter((r) => r.path === "/token");
			expect(token).toHaveLength(1);
			expect(token[0]?.headers.authorization).toMatch(/^Basic /);
			expect(token[0]?.body).not.toContain(fake.clientSecret);
			expect(token[0]?.body).toContain("code_verifier=");
		});

		it("signs a returning person in again without a second account", async () => {
			const p = person();
			await login({ sub: p.sub, email: p.email });
			const again = await login({ sub: p.sub, email: p.email });
			expect(hasSession(again)).toBe(true);
			expect(
				await h.db.db.select().from(ssoIdentity).where(eq(ssoIdentity.subject, p.sub)),
			).toHaveLength(1);
		});

		it("keeps the return path only when it is a same-site path", async () => {
			const p = person();
			const begun = await begin(providerId, `&next=${encodeURIComponent("/projects")}`);
			expect(where(await login({ sub: p.sub, email: p.email }, {}, { begun }))).toBe("/projects");
			for (const next of [
				"//evil.example",
				"https://evil.example",
				"/\\evil.example",
				"/api/trpc",
			]) {
				const q = await begin(providerId, `&next=${encodeURIComponent(next)}`);
				const q2 = person();
				expect(where(await login({ sub: q2.sub, email: q2.email }, {}, { begun: q }))).toBe("/");
			}
		});

		it("carries PKCE, a nonce and a state in the authorization request", async () => {
			const begun = await begin();
			const params = new URL(begun.url).searchParams;
			expect(params.get("code_challenge_method")).toBe("S256");
			expect(params.get("code_challenge")?.length).toBeGreaterThanOrEqual(43);
			expect(params.get("nonce")?.length).toBeGreaterThanOrEqual(20);
			expect(params.get("state")?.length).toBeGreaterThanOrEqual(40);
			expect(params.get("redirect_uri")).toBe(`${BASE_URL}/api/auth/sso/callback`);
			expect(params.get("scope")).toContain("openid");
			expect(begun.binder.length).toBeGreaterThanOrEqual(40);
			const rows = await h.db.db.select().from(ssoLogin);
			expect(rows.some((r) => r.codeVerifier.startsWith("wenv1."))).toBe(true);
			expect(JSON.stringify(rows)).not.toContain(begun.state);
		});

		it("applies role mappings and never lets a mapping or a claim reach owner", async () => {
			const p = person();
			const res = await login({
				sub: p.sub,
				email: p.email,
				groups: ["everyone", "platform-admins"],
			});
			const cookie = res.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			expect((await h.callerWith({ cookie }).me.get()).orgs.find((o) => o.id === orgId)?.role).toBe(
				"admin",
			);
			// Claims that name owner, in the groups or as a role, change nothing.
			const q = person();
			const sneaky = await login({
				sub: q.sub,
				email: q.email,
				groups: ["owner"],
				role: "owner",
				roles: ["owner"],
			});
			const sneakyCookie = sneaky.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			expect(
				(await h.callerWith({ cookie: sneakyCookie }).me.get()).orgs.find((o) => o.id === orgId)
					?.role,
			).toBe("developer");
		});

		it("moves a member to the mapped role at the next login but leaves an owner alone", async () => {
			const p = person();
			await login({ sub: p.sub, email: p.email });
			const promoted = await login({ sub: p.sub, email: p.email, groups: ["platform-admins"] });
			const cookie = promoted.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			expect((await h.callerWith({ cookie }).me.get()).orgs.find((o) => o.id === orgId)?.role).toBe(
				"admin",
			);
			expect(
				(
					await h.db.db.select().from(auditLog).where(eq(auditLog.action, "member.role_change"))
				).some((r) => r.metadata.via === "sso"),
			).toBe(true);
		});

		it("refuses an email that already belongs to a local account, and does not link it", async () => {
			const before = await h.db.db.select().from(ssoIdentity);
			const local = await h.addUser(orgId, "viewer", "taken");
			await h.db.db
				.update(user)
				.set({ email: "taken@corp.example" })
				.where(eq(user.id, local.userId));
			const res = await login({ sub: "takeover-1", email: "taken@corp.example" });
			expect(failure(res)).toBe("exists");
			expect(hasSession(res)).toBe(false);
			expect(await h.db.db.select().from(ssoIdentity)).toHaveLength(before.length);
			expect((await failedAudit("exists")).length).toBeGreaterThan(0);
		});

		it("treats a local account with a differently cased address as the same address", async () => {
			const local = await h.addUser(orgId, "viewer", "mixed");
			await h.db.db
				.update(user)
				.set({ email: "Mixed.Case@Corp.Example" })
				.where(eq(user.id, local.userId));
			const res = await login({ sub: "takeover-case", email: "mixed.case@corp.example" });
			expect(failure(res)).toBe("exists");
			expect(hasSession(res)).toBe(false);
		});

		it("lets a signed-in person link their own account, only with their own email, and then sign in through it", async () => {
			const mine = await h.addUser(orgId, "developer", "linker");
			await h.db.db
				.update(user)
				.set({ email: "linker@corp.example" })
				.where(eq(user.id, mine.userId));
			const cookie = await h.signIn("linker@corp.example");
			// Linking needs a session: without one the start is refused.
			const anon = await request(`/api/auth/sso/start?provider=${providerId}&mode=link`);
			expect(new URL(where(anon), BASE_URL).searchParams.get("sso_error")).toBe("invalid");
			const wrongMail = await login(
				{ sub: "link-sub", email: "someone-else@corp.example" },
				{},
				{ begun: await begin(providerId, "&mode=link", cookie) },
			);
			expect(failure(wrongMail)).toBe("mismatch");
			const linked = await login(
				{ sub: "link-sub", email: "linker@corp.example" },
				{},
				{ begun: await begin(providerId, "&mode=link", cookie) },
			);
			expect(where(linked)).toBe("/settings/security?sso=linked");
			expect(hasSession(linked)).toBe(false);
			const viaSso = await login({ sub: "link-sub", email: "linker@corp.example" });
			expect(hasSession(viaSso)).toBe(true);
			const cookie2 = viaSso.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			expect((await h.callerWith({ cookie: cookie2 }).me.get()).user.id).toBe(mine.userId);
			// Someone else cannot attach the same identity to their account.
			const other = await h.addUser(orgId, "developer", "thief");
			await h.db.db
				.update(user)
				.set({ email: "thief@corp.example" })
				.where(eq(user.id, other.userId));
			const thiefCookie = await h.signIn("thief@corp.example");
			const stolen = await login(
				{ sub: "link-sub", email: "thief@corp.example" },
				{},
				{ begun: await begin(providerId, "&mode=link", thiefCookie) },
			);
			expect(failure(stolen)).toBe("exists");
			// Listing and unlinking for the owner of the identity.
			const mineCaller = h.callerWith({ cookie: cookie2 });
			expect(
				(await mineCaller.sso.myIdentities()).items.find((i) => i.providerId === providerId),
			).toMatchObject({ linked: true, email: "linker@corp.example" });
			await mineCaller.sso.unlink({ providerId });
			expect(
				(await mineCaller.sso.myIdentities()).items.find((i) => i.providerId === providerId)
					?.linked,
			).toBe(false);
		});

		it("refuses an unlink that would leave a person without any way to sign in", async () => {
			const p = person();
			const res = await login({ sub: p.sub, email: p.email });
			const caller = h.callerWith({
				cookie: res.headers
					.getSetCookie()
					.map((c) => c.split(";")[0])
					.join("; "),
			});
			expect((await caller.sso.myIdentities()).canUnlink).toBe(false);
			expect(await codeOf(() => caller.sso.unlink({ providerId }))).toBe("UNPROCESSABLE_CONTENT");
		});

		describe("is refused when", () => {
			const refused = async (code: string, res: Response, audited = true) => {
				expect(failure(res)).toBe(code);
				expect(hasSession(res)).toBe(false);
				if (audited) expect((await failedAudit(code)).length).toBeGreaterThan(0);
			};

			it("the nonce is not the one of this sign-in", async () => {
				await refused("invalid", await login({ nonce: "somebody-elses-nonce" }));
			});
			it("the audience is another client", async () => {
				await refused("invalid", await login({ aud: "another-client" }));
				await refused("invalid", await login({ aud: ["another-client", "x"] }));
			});
			it("several audiences name us but the authorized party is someone else", async () => {
				await refused(
					"invalid",
					await login({ aud: [fake.clientId, "another-client"], azp: "another-client" }),
				);
			});
			it("the issuer differs", async () => {
				await refused("invalid", await login({ iss: "https://evil.example" }));
			});
			it("the token has expired, even allowing for clock skew", async () => {
				const past = Math.floor(Date.now() / 1000) - 3600;
				await refused("invalid", await login({ exp: past, iat: past - 300 }));
			});
			it("the token is not valid yet or was issued in the future", async () => {
				const future = Math.floor(Date.now() / 1000) + 3600;
				await refused("invalid", await login({ nbf: future }));
				await refused("invalid", await login({ iat: future, exp: future + 300 }));
			});
			it("the token has no expiry", async () => {
				await refused("invalid", await login({ exp: undefined as unknown as number }));
			});
			it("the email is not verified, or only looks verified", async () => {
				await refused("unverified", await login({ email_verified: false }));
				await refused("unverified", await login({ email_verified: "true" }));
				await refused("unverified", await login({ email_verified: 1 }));
				await refused("unverified", await login({ email_verified: undefined }));
			});
			it("there is no email at all", async () => {
				await refused("unverified", await login({ email: undefined }));
			});
			it("the email domain is not on the allowlist, exactly", async () => {
				for (const email of [
					"x@gmail.com",
					"x@evil-corp.example",
					"x@corp.example.evil.com",
					"x@sub.corp.example",
					"a@b@corp.example",
				]) {
					const res = await login({ email });
					expect(hasSession(res)).toBe(false);
					expect(["domain", "invalid"]).toContain(failure(res));
				}
				await refused("domain", await login({ email: "x@gmail.com" }));
			});
			it("the token is unsigned (alg none)", async () => {
				await refused("invalid", await login({}, { alg: "none" }));
				await refused("invalid", await login({}, { alg: "none", kid: null }));
			});
			it("the token is an HMAC signed with the provider's public key", async () => {
				await refused("invalid", await login({}, { alg: "HS256" }));
				await refused("invalid", await login({}, { alg: "HS256", kid: null }));
			});
			it("the signature is forged or the token names no key it could be checked against", async () => {
				await refused("invalid", await login({}, { forgeSignature: true }));
				await refused("invalid", await login({}, { forgeSignature: true, alg: "ES256" }));
				await refused("invalid", await login({}, { kid: "unknown-key" }));
				await refused("invalid", await login({}, { extraHeader: { crit: ["exp"] } }));
			});
			it("the state is unknown, was used before, or the browser is another one", async () => {
				const begun = await begin();
				await refused("invalid", await login({}, {}, { begun, state: "forged-state" }), false);
				const first = await login({}, {}, { begun });
				expect(hasSession(first)).toBe(true);
				await refused("invalid", await login({}, {}, { begun }), false);
				const other = await begin();
				await refused(
					"invalid",
					await login({}, {}, { begun: other, binder: begun.binder }),
					false,
				);
				const stolen = await begin();
				await refused("invalid", await login({}, {}, { begun: stolen, binder: null }), false);
				// A state that failed once is spent: the right browser cannot retry it.
				expect(failure(await login({}, {}, { begun: stolen }))).toBe("invalid");
			});
			it("the provider reports an error or the code is not valid", async () => {
				const begun = await begin();
				expect(
					failure(await callback({ error: "access_denied", state: begun.state }, begun.binder)),
				).toBe("denied");
				const again = await begin();
				expect(
					failure(await callback({ code: "made-up-code", state: again.state }, again.binder)),
				).toBe("invalid");
				const none = await begin();
				expect(failure(await callback({ state: none.state }, none.binder))).toBe("invalid");
			});
			it("the provider is disabled or deleted before the callback", async () => {
				const own = await createProvider();
				const begun = await begin(own.id);
				await owner.caller.sso.update({ id: own.id, enabled: false });
				expect(failure(await login({}, {}, { begun }))).toBe("disabled");
				const none = await request(`/api/auth/sso/start?provider=${own.id}`);
				expect(new URL(where(none), BASE_URL).searchParams.get("sso_error")).toBe("disabled");
				const gone = await request("/api/auth/sso/start?provider=sso_missing");
				expect(new URL(where(gone), BASE_URL).searchParams.get("sso_error")).toBe("disabled");
			});
			it("the discovery document moves the token endpoint to another host, and the secret is not sent there", async () => {
				const original = fake.metadata.token_endpoint;
				const begun = await begin();
				fake.metadata.token_endpoint = "http://127.0.0.2:9/token";
				clearOidcCaches();
				try {
					const res = await login({}, {}, { begun });
					expect(failure(res)).toBe("endpoint");
					expect(fake.requests.filter((r) => r.path === "/token")).toHaveLength(0);
				} finally {
					fake.metadata.token_endpoint = original;
					clearOidcCaches();
				}
			});
			it("a removed member signs in again", async () => {
				const p = person();
				await login({ sub: p.sub, email: p.email });
				const account = (await h.db.db.select().from(user).where(eq(user.email, p.email)))[0];
				await h.db.db.delete(member).where(eq(member.userId, account?.id ?? ""));
				expect(failure(await login({ sub: p.sub, email: p.email }))).toBe("removed");
			});
		});

		it("accepts ES256 tokens", async () => {
			const p = person();
			expect(hasSession(await login({ sub: p.sub, email: p.email }, { alg: "ES256" }))).toBe(true);
		});

		it("answers the callback without leaking details to the browser", async () => {
			const begun = await begin();
			const res = await login({ email: "x@gmail.com" }, {}, { begun });
			expect(where(res)).toBe("/sign-in?sso_error=domain");
			expect(JSON.stringify(res.headers)).not.toContain("gmail");
		});
	});

	describe("enforcing single sign-on", () => {
		let linkedAdmin: Actor;

		beforeAll(async () => {
			linkedAdmin = await h.addUser(orgId, "admin", "linked-admin");
		});

		it("cannot be turned on without an enabled provider, or by someone who would be locked out", async () => {
			const lonely = await h.createOrg("No provider");
			const lonelyOwner = await h.addUser(lonely, "owner");
			expect(await codeOf(() => lonelyOwner.caller.sso.setEnforce({ enforce: true }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => admin.caller.sso.setEnforce({ enforce: true }))).toBe(
				"UNPROCESSABLE_CONTENT",
			);
			await h.db.db.insert(ssoIdentity).values({
				id: "ssi_enforce_test",
				providerId,
				userId: linkedAdmin.userId,
				subject: "enforce-admin",
				email: linkedAdmin.email,
			});
			expect(await codeOf(() => linkedAdmin.caller.sso.setEnforce({ enforce: true }))).toBe("OK");
			await owner.caller.sso.setEnforce({ enforce: false });
		});

		it("blocks password sign-in for non-owners, lets owners keep it, and audits the refusal", async () => {
			await owner.caller.sso.setEnforce({ enforce: true });
			try {
				for (const actor of [admin, developer, viewer]) {
					const res = await request("/api/auth/sign-in/email", {
						method: "POST",
						headers: { "content-type": "application/json", origin: BASE_URL },
						body: JSON.stringify({ email: actor.email, password: PASSWORD }),
					});
					expect(res.status).toBe(403);
					expect(JSON.stringify(await res.json())).toContain("SSO_REQUIRED");
					expect(res.headers.getSetCookie().some((c) => c.startsWith("wcws.session_token="))).toBe(
						false,
					);
				}
				const wrong = await request("/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json", origin: BASE_URL },
					body: JSON.stringify({ email: developer.email, password: "wrong password wrong" }),
				});
				// A wrong password reveals nothing about the organization's policy.
				expect(wrong.status).toBe(401);
				expect(await h.signIn(owner.email)).toContain("wcws.session_token=");
				expect((await failedAudit("sso_required")).length).toBe(0);
				const refusals = (
					await h.db.db.select().from(auditLog).where(eq(auditLog.action, "auth.login_failed"))
				).filter((r) => r.metadata.reason === "sso_required");
				expect(refusals.length).toBeGreaterThanOrEqual(3);
			} finally {
				await owner.caller.sso.setEnforce({ enforce: false });
			}
			expect(await h.signIn(developer.email)).toContain("wcws.session_token=");
		});

		it("refuses every local way of creating a session for a non-owner, and only the SSO callback may", async () => {
			await owner.caller.sso.setEnforce({ enforce: true });
			try {
				const context = await h.deps.auth.$context;
				expect(
					await codeOf(() => context.internalAdapter.createSession(developer.userId)),
				).not.toBe("OK");
				const session = await asSsoSession(() =>
					context.internalAdapter.createSession(developer.userId),
				);
				expect(session?.userId).toBe(developer.userId);
				await context.internalAdapter.createSession(owner.userId);
			} finally {
				await owner.caller.sso.setEnforce({ enforce: false });
			}
		});

		it("lets SSO sign-in through while enforced, and keeps the last provider from being removed or disabled", async () => {
			const sole = await h.createOrg("Sole provider");
			const soleOwner = await h.addUser(sole, "owner");
			await soleOwner.caller.settings.update({
				...(await soleOwner.caller.settings.get()),
				allowPrivateSsoProviders: true,
			});
			const only = await soleOwner.caller.sso.create(providerInput());
			await soleOwner.caller.sso.setEnforce({ enforce: true });
			expect(await codeOf(() => soleOwner.caller.sso.delete({ id: only.id }))).toBe("CONFLICT");
			expect(await codeOf(() => soleOwner.caller.sso.update({ id: only.id, enabled: false }))).toBe(
				"CONFLICT",
			);
			const begun = await begin(only.id);
			const p = person();
			const res = await login({ sub: p.sub, email: p.email }, {}, { begun });
			expect(hasSession(res)).toBe(true);
			await soleOwner.caller.sso.setEnforce({ enforce: false });
			expect(await codeOf(() => soleOwner.caller.sso.delete({ id: only.id }))).toBe("OK");
		});

		it("never locks out the owner of one organization because another one enforces", async () => {
			const other = await h.createOrg("Enforcing org");
			const otherOwner = await h.addUser(other, "owner");
			await otherOwner.caller.settings.update({
				...(await otherOwner.caller.settings.get()),
				allowPrivateSsoProviders: true,
			});
			await otherOwner.caller.sso.create(providerInput());
			await otherOwner.caller.sso.setEnforce({ enforce: true });
			await h.db.db.insert(member).values({
				id: newId("mem"),
				organizationId: other,
				userId: owner.userId,
				role: "developer",
			});
			expect(await h.signIn(owner.email)).toContain("wcws.session_token=");
			// A plain member of the enforcing organization, who owns nothing, is blocked.
			await h.db.db
				.insert(member)
				.values({ id: newId("mem"), organizationId: other, userId: viewer.userId, role: "viewer" });
			expect(await codeOf(() => h.signIn(viewer.email))).not.toBe("OK");
			await otherOwner.caller.sso.setEnforce({ enforce: false });
		});
	});

	const sessionCookie = (res: Response) =>
		res.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");

	describe("roles a provider may hand out", () => {
		const delegateRole = () =>
			h.addCustomRole(
				orgId,
				[...(permissionsForBuiltinRole("viewer") ?? []), "sso:create", "sso:read", "sso:update"],
				"sso-delegate",
			);

		it("refuses a member holding sso:create who names a role above their own, at create and at update", async () => {
			const delegate = await h.addUser(orgId, await delegateRole(), "delegate");
			const group = [{ group: "platform-admins", role: "admin" }];
			expect(
				await codeOf(() => delegate.caller.sso.create(providerInput({ defaultRole: "admin" }))),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					delegate.caller.sso.create(providerInput({ defaultRole: "viewer", roleMappings: group })),
				),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() => delegate.caller.sso.create(providerInput({ defaultRole: "developer" }))),
			).toBe("FORBIDDEN");
			const mine = await delegate.caller.sso.create(
				providerInput({ defaultRole: "viewer", roleMappings: [] }),
			);
			const row = (await h.db.db.select().from(ssoProvider).where(eq(ssoProvider.id, mine.id)))[0];
			expect(row?.rolesSetBy).toBe(delegate.userId);
			expect(
				await codeOf(() => delegate.caller.sso.update({ id: mine.id, defaultRole: "admin" })),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() => delegate.caller.sso.update({ id: mine.id, roleMappings: group })),
			).toBe("FORBIDDEN");
			expect(
				(await h.db.db.select().from(ssoProvider).where(eq(ssoProvider.id, mine.id)))[0],
			).toMatchObject({
				defaultRole: "viewer",
				roleMappings: [],
			});
		});

		it("lets that member change settings that are not roles on a provider whose roles are higher than theirs", async () => {
			const delegate = await h.addUser(orgId, await delegateRole(), "delegate");
			const high = await createProvider({ defaultRole: "admin", roleMappings: [] });
			const renamed = await delegate.caller.sso.update({
				id: high.id,
				name: `Renamed ${++counter}`,
			});
			expect(renamed.defaultRole).toBe("admin");
			const row = (await h.db.db.select().from(ssoProvider).where(eq(ssoProvider.id, high.id)))[0];
			expect(row?.rolesSetBy).toBe(owner.userId);
		});

		it("stops handing out a role once the person who set it up no longer holds it, and resumes when someone who does saves it", async () => {
			const setter = await h.addUser(orgId, "admin", "setter");
			const made = await setter.caller.sso.create(
				providerInput({
					defaultRole: "developer",
					roleMappings: [{ group: "platform-admins", role: "admin" }],
				}),
			);
			const enter = async (claims: TokenClaims) =>
				login(claims, {}, { begun: await begin(made.id) });

			const first = person();
			expect(
				hasSession(
					await enter({ sub: first.sub, email: first.email, groups: ["platform-admins"] }),
				),
			).toBe(true);

			// The setter is demoted below the roles the provider gives.
			await h.db.db.update(member).set({ role: "viewer" }).where(eq(member.userId, setter.userId));
			const refused = person();
			const res = await enter({ sub: refused.sub, email: refused.email });
			expect(failure(res)).toBe("role");
			expect(await h.db.db.select().from(user).where(eq(user.email, refused.email))).toHaveLength(
				0,
			);

			// A returning member keeps their role: a mapping the setter cannot grant is not applied.
			const again = await enter({ sub: first.sub, email: first.email, groups: [] });
			expect(hasSession(again)).toBe(true);

			// An owner saves the roles again: the provider works for the roles the owner can give.
			await owner.caller.sso.update({ id: made.id, defaultRole: "viewer" });
			const later = person();
			expect(hasSession(await enter({ sub: later.sub, email: later.email }))).toBe(true);
			const account = (await h.db.db.select().from(user).where(eq(user.email, later.email)))[0];
			const membership = (
				await h.db.db
					.select()
					.from(member)
					.where(eq(member.userId, account?.id ?? "x"))
			)[0];
			expect(membership?.role).toBe("viewer");
		});

		it("does not move an existing member to a mapped role the setter no longer holds", async () => {
			const setter = await h.addUser(orgId, "admin", "setter2");
			const made = await setter.caller.sso.create(
				providerInput({
					defaultRole: "viewer",
					roleMappings: [{ group: "platform-admins", role: "admin" }],
				}),
			);
			const p = person();
			await login({ sub: p.sub, email: p.email }, {}, { begun: await begin(made.id) });
			await h.db.db
				.update(member)
				.set({ role: "developer" })
				.where(eq(member.userId, setter.userId));
			const res = await login(
				{ sub: p.sub, email: p.email, groups: ["platform-admins"] },
				{},
				{ begun: await begin(made.id) },
			);
			expect(hasSession(res)).toBe(true);
			const account = (await h.db.db.select().from(user).where(eq(user.email, p.email)))[0];
			const membership = (
				await h.db.db
					.select()
					.from(member)
					.where(eq(member.userId, account?.id ?? "x"))
			)[0];
			expect(membership?.role).toBe("viewer");
		});
	});

	describe("accounts created by single sign-on and other organizations' invitations", () => {
		const invitationIdOf = (inviteUrl: string) => inviteUrl.slice(inviteUrl.lastIndexOf("/") + 1);

		it("does not let another organization's provider take over a pending invitation", async () => {
			const victim = `victim${++counter}@corp.example`;
			// Elsewhere's owner invites a person who has no account yet.
			const invite = await outsider.caller.org.invite({ email: victim, role: "viewer" });
			const invitationId = invitationIdOf(invite.inviteUrl);

			// The Sso organization's provider vouches for the same address and provisions an account for it.
			const res = await login({ sub: `squat-${counter}`, email: victim });
			expect(hasSession(res)).toBe(true);
			const squatter = h.callerWith({ cookie: sessionCookie(res) });

			expect(await squatter.me.pendingInvitations()).toEqual([]);
			expect(await codeOf(() => squatter.org.acceptInvitation({ invitationId }))).toBe("FORBIDDEN");
			const joined = await h.db.db
				.select()
				.from(member)
				.where(eq(member.organizationId, outsider.orgId));
			expect(joined.map((m) => m.userId)).toEqual([outsider.userId]);
		});

		it("keeps the binding when the provider that created the account is deleted", async () => {
			const victim = `victim${++counter}@corp.example`;
			const doomed = await createProvider();
			const invite = await outsider.caller.org.invite({ email: victim, role: "viewer" });
			const res = await login(
				{ sub: `squat-${counter}`, email: victim },
				{},
				{ begun: await begin(doomed.id) },
			);
			const squatter = h.callerWith({ cookie: sessionCookie(res) });
			await owner.caller.sso.delete({ id: doomed.id });
			expect(await squatter.me.pendingInvitations()).toEqual([]);
			expect(
				await codeOf(() =>
					squatter.org.acceptInvitation({ invitationId: invitationIdOf(invite.inviteUrl) }),
				),
			).toBe("FORBIDDEN");
		});

		it("lets the same organization invite such an account again, and the account accept it", async () => {
			const p = person();
			const res = await login({ sub: p.sub, email: p.email });
			const account = (await h.db.db.select().from(user).where(eq(user.email, p.email)))[0];
			expect(account?.ssoOrganizationId).toBe(orgId);
			await owner.caller.org.removeMember({ userId: account?.id ?? "x" });
			const invite = await owner.caller.org.invite({ email: p.email, role: "viewer" });
			const signedIn = h.callerWith({ cookie: sessionCookie(res) });
			const pending = await signedIn.me.pendingInvitations();
			expect(pending.map((i) => i.invitationId)).toEqual([invitationIdOf(invite.inviteUrl)]);
			await signedIn.org.acceptInvitation({ invitationId: invitationIdOf(invite.inviteUrl) });
			const back = (
				await h.db.db
					.select()
					.from(member)
					.where(eq(member.userId, account?.id ?? "x"))
			)[0];
			expect(back).toMatchObject({ organizationId: orgId, role: "viewer" });
		});

		it("leaves accounts that did not come from single sign-on free to accept any organization's invitation", async () => {
			const invite = await outsider.caller.org.invite({ email: viewer.email, role: "viewer" });
			const pending = await viewer.caller.me.pendingInvitations();
			expect(pending.map((i) => i.invitationId)).toContain(invitationIdOf(invite.inviteUrl));
		});
	});

	describe("the public provider list", () => {
		it("shows the operator organization's providers, and another organization's only for its own email domain", async () => {
			await outsider.caller.settings.update({
				...(await outsider.caller.settings.get()),
				allowPrivateSsoProviders: true,
			});
			const tenant = await outsider.caller.sso.create(
				providerInput({
					name: "Tenant IdP",
					allowedDomains: ["tenant-corp.example"],
					roleMappings: [],
					defaultRole: "viewer",
				}),
			);
			const list = async (input?: { email: string }) => {
				const query = input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : "";
				const res = await request(`/api/trpc/sso.providers${query}`);
				// The shape of this API's plain-JSON tRPC envelope for a query; the test only reads what it just asked for.
				const body = (await res.json()) as {
					result: { data: { providers: { id: string; name: string }[] } };
				};
				return body.result.data.providers;
			};
			const ids = async (input?: { email: string }) => (await list(input)).map((p) => p.id);
			expect(await ids()).toContain(providerId);
			expect(await ids()).not.toContain(tenant.id);
			expect(await ids({ email: "someone@else.example" })).not.toContain(tenant.id);
			expect(await ids({ email: "not an email" })).not.toContain(tenant.id);
			expect(await ids({ email: "Pat@Tenant-Corp.example" })).toContain(tenant.id);
			expect(await ids({ email: "Pat@Tenant-Corp.example" })).toContain(providerId);
			for (const p of await list({ email: "pat@tenant-corp.example" })) {
				expect(Object.keys(p).sort()).toEqual(["id", "name"]);
			}
		});
	});
});
