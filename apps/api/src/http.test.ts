import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureSetupToken } from "@wcws/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE_URL, createHarness, type Harness, PASSWORD, readJson } from "../test/harness";
import { isExposedAuthPath } from "./auth";

const json = (origin?: string) => ({
	"content-type": "application/json",
	...(origin ? { origin } : {}),
});

describe("HTTP layer", () => {
	let h: Harness;
	let cookie = "";

	beforeAll(async () => {
		h = await createHarness();
		mkdirSync(join(h.webDist, "assets"));
		writeFileSync(join(h.webDist, "index.html"), "<!doctype html><title>wcws</title>");
		writeFileSync(join(h.webDist, "assets", "app-abc123.js"), "console.log(1)");
		writeFileSync(join(h.dataDir, "secret.txt"), "outside-root");
		const orgId = await h.createOrg("Http");
		const owner = await h.addUser(orgId, "owner");
		cookie = owner.cookie;
	});
	afterAll(async () => {
		await h.close();
	});

	describe("health", () => {
		it("serves /healthz and /readyz with a database check", async () => {
			expect(await (await h.app.request("/healthz")).json()).toEqual({ status: "ok" });
			const ready = await h.app.request("/readyz");
			expect(ready.status).toBe(200);
			expect(await ready.json()).toEqual({ status: "ok", database: "ok" });
		});
	});

	describe("security headers", () => {
		it("sends a strict CSP without inline scripts and the usual hardening headers", async () => {
			const res = await h.app.request("/healthz");
			const csp = res.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("default-src 'self'");
			expect(csp).toMatch(/script-src 'self'(;|$)/);
			expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
			expect(csp).not.toMatch(/script-src[^;]*unsafe-eval/);
			expect(csp).toContain("connect-src 'self' ws://localhost:4100 wss://localhost:4100");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).toContain("object-src 'none'");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("x-frame-options")).toBe("DENY");
			expect(res.headers.get("referrer-policy")).toBe("no-referrer");
			expect(res.headers.get("x-request-id")).toMatch(/^[A-Za-z0-9_.-]{8,64}$/);
		});

		it("lets forms post only to this site and github.com (the GitHub App manifest form)", async () => {
			const res = await h.app.request("/healthz");
			const csp = res.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("form-action 'self' https://github.com;");
		});

		it("keeps API responses out of caches and echoes a valid caller request id", async () => {
			const res = await h.app.request("/api/trpc/setup.status", {
				headers: { "x-request-id": "trace-abc-12345" },
			});
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.headers.get("x-request-id")).toBe("trace-abc-12345");
			const bad = await h.app.request("/healthz", {
				headers: { "x-request-id": "bad id with spaces" },
			});
			expect(bad.headers.get("x-request-id")).not.toBe("bad id with spaces");
		});
	});

	describe("origin / CSRF checks", () => {
		const call = (headers: Record<string, string>) =>
			h.app.request("/api/trpc/project.create", {
				method: "POST",
				headers,
				body: JSON.stringify({ name: "csrf" }),
			});

		it("rejects state-changing requests from an untrusted origin", async () => {
			const res = await call({ ...json("https://evil.example"), cookie });
			expect(res.status).toBe(403);
		});

		it("rejects cookie-authenticated mutations that carry no Origin header", async () => {
			expect((await call({ ...json(), cookie })).status).toBe(403);
		});

		it("rejects cross-site fetches even with a trusted-looking origin header absent", async () => {
			expect(
				(await call({ ...json(BASE_URL), cookie, "sec-fetch-site": "cross-site" })).status,
			).toBe(403);
		});

		it("accepts the trusted origin, and cookie-less calls without Origin (API clients)", async () => {
			const ok = await call({ ...json(BASE_URL), cookie });
			expect(ok.status).toBe(200);
			const noCookie = await call(json());
			expect(noCookie.status).toBe(401);
		});

		it("allows safe methods from anywhere", async () => {
			const res = await h.app.request("/api/trpc/setup.status", {
				headers: { origin: "https://evil.example" },
			});
			expect(res.status).toBe(200);
		});

		it("honours WCWS_TRUSTED_ORIGINS", async () => {
			const h2 = await createHarness({ WCWS_TRUSTED_ORIGINS: "http://localhost:5173" });
			try {
				const res = await h2.app.request("/api/trpc/setup.complete", {
					method: "POST",
					headers: json("http://localhost:5173"),
					body: "{}",
				});
				expect(res.status).not.toBe(403);
			} finally {
				await h2.close();
			}
		});
	});

	describe("Better Auth exposure", () => {
		it("only exposes the allow-listed auth endpoints", async () => {
			for (const path of [
				"/sign-up/email",
				"/organization/create",
				"/organization/remove-member",
				"/api-key/create",
				"/request-password-reset",
				"/delete-user",
				"/change-email",
			]) {
				expect(isExposedAuthPath(path), path).toBe(false);
				const res = await h.app.request(`/api/auth${path}`, {
					method: "POST",
					headers: json(BASE_URL),
					body: "{}",
				});
				expect(res.status, path).toBe(404);
			}
			expect(isExposedAuthPath("/sign-in/email")).toBe(true);
			expect(isExposedAuthPath("/two-factor/verify-totp")).toBe(true);
		});

		it("signs in over HTTP with secure cookie attributes and audits the login", async () => {
			const owner = await h.addUser(await h.createOrg("Login org"), "owner", "http-user");
			const res = await h.app.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: json(BASE_URL),
				body: JSON.stringify({ email: owner.email, password: PASSWORD }),
			});
			expect(res.status).toBe(200);
			const set = res.headers.getSetCookie().find((c) => c.startsWith("wcws.session_token="));
			expect(set).toMatch(/HttpOnly/i);
			expect(set).toMatch(/SameSite=Strict/i);
			expect(set).toMatch(/Path=\//);
			const audit = await owner.caller.audit.list({ action: "auth.login" });
			expect(audit.items.length).toBeGreaterThan(0);
		});

		it("audits failed logins and does not reveal whether the account exists", async () => {
			const owner = await h.addUser(await h.createOrg("Fail org"), "owner", "fail-user");
			const wrong = await h.app.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: json(BASE_URL),
				body: JSON.stringify({ email: owner.email, password: "wrong-password-123" }),
			});
			const missing = await h.app.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: json(BASE_URL),
				body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
			});
			expect(wrong.status).toBe(401);
			expect(missing.status).toBe(401);
			expect(await wrong.json()).toEqual(await missing.json());
			const entries = await owner.caller.audit.list({ action: "auth.login_failed" });
			expect(entries.items.length).toBeGreaterThan(0);
			expect(entries.items[0]).toMatchObject({ actorId: owner.userId, actorLabel: owner.email });
		});

		it("rate limits credential endpoints per client address", async () => {
			const h3 = await createHarness();
			try {
				const statuses: number[] = [];
				for (let i = 0; i < 14; i++) {
					const res = await h3.app.request("/api/auth/sign-in/email", {
						method: "POST",
						headers: json(BASE_URL),
						body: JSON.stringify({ email: "x@example.com", password: "wrong-password-123" }),
					});
					statuses.push(res.status);
					if (res.status === 429) expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
				}
				expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
				expect(statuses.slice(10).every((s) => s === 429)).toBe(true);
			} finally {
				await h3.close();
			}
		});
	});

	describe("end to end over HTTP", () => {
		it("runs setup with the on-disk token and then uses the session cookie", async () => {
			const h4 = await createHarness();
			try {
				const token = await ensureSetupToken(h4.deps.db, h4.dataDir);
				const status = await h4.app.request("/api/trpc/setup.status");
				expect((await readJson<{ result: { data: unknown } }>(status)).result.data).toEqual({
					needsSetup: true,
				});
				const done = await h4.app.request("/api/trpc/setup.complete", {
					method: "POST",
					headers: json(BASE_URL),
					body: JSON.stringify({
						token,
						name: "Owner",
						email: "owner@example.com",
						password: PASSWORD,
						organizationName: "Setup Org",
					}),
				});
				expect(done.status).toBe(200);
				const sessionCookie = (done.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
				const me = await h4.app.request("/api/trpc/me.get", { headers: { cookie: sessionCookie } });
				const data = (await readJson<{ result: { data: { org: { role: string } } } }>(me)).result
					.data;
				expect(data.org.role).toBe("owner");
				const again = await h4.app.request("/api/trpc/setup.complete", {
					method: "POST",
					headers: json(BASE_URL),
					body: JSON.stringify({
						token,
						name: "Owner",
						email: "o2@example.com",
						password: PASSWORD,
						organizationName: "Second",
					}),
				});
				expect(again.status).toBe(409);
			} finally {
				await h4.close();
			}
		});

		it("maps errors without leaking internals", async () => {
			const res = await h.app.request(
				"/api/trpc/project.get?input=%7B%22id%22%3A%22prj_missing%22%7D",
				{ headers: { cookie } },
			);
			expect(res.status).toBe(404);
			const body = await readJson<{ error: { message: string; data: { appCode: string } } }>(res);
			expect(body.error.message).toBe("Project not found");
			expect(body.error.data.appCode).toBe("NOT_FOUND");
			expect(JSON.stringify(body)).not.toMatch(/stack|node_modules|select /i);
			const invalid = await h.app.request("/api/trpc/project.get?input=%7B%7D", {
				headers: { cookie },
			});
			expect(invalid.status).toBe(400);
			expect(
				(await readJson<{ error: { data: { issues: { path: string }[] } } }>(invalid)).error.data
					.issues[0]?.path,
			).toBe("id");
		});

		it("returns JSON 404 for unknown API paths", async () => {
			const res = await h.app.request("/api/nope");
			expect(res.status).toBe(404);
			expect(await res.json()).toEqual({ error: "Not found" });
		});
	});

	describe("static site", () => {
		it("serves the SPA with fallback and immutable hashed assets", async () => {
			const index = await h.app.request("/");
			expect(index.status).toBe(200);
			expect(index.headers.get("content-type")).toContain("text/html");
			expect(index.headers.get("cache-control")).toBe("no-cache");
			const route = await h.app.request("/projects/prj_123/services");
			expect(await route.text()).toContain("<title>wcws</title>");
			const asset = await h.app.request("/assets/app-abc123.js");
			expect(asset.headers.get("cache-control")).toContain("immutable");
			expect(asset.headers.get("content-type")).toContain("javascript");
		});

		it("does not fall back for API-owned paths or missing files, and blocks traversal", async () => {
			expect((await h.app.request("/assets/missing.js")).status).toBe(404);
			expect((await h.app.request("/hooks/git/gpr_1")).status).toBe(404);
			expect((await h.app.request("/%2e%2e/secret.txt")).status).not.toBe(200);
			expect((await h.app.request("/..%2fsecret.txt")).status).not.toBe(200);
			expect((await h.app.request("/%00")).status).toBe(400);
		});
	});
});
