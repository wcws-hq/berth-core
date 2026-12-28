import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureSetupToken, organization, user } from "@wcws/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, createHarness, type Harness, PASSWORD } from "../test/harness";

const body = (token: string, over: Record<string, unknown> = {}) => ({
	token,
	name: "Dana Whitfield",
	email: "Dana@Example.com",
	password: PASSWORD,
	organizationName: "Northwind Platform",
	...over,
});

describe("first-run setup", () => {
	let h: Harness;
	let token: string;
	const tokenPath = () => join(h.dataDir, ".setup-token");

	beforeAll(async () => {
		h = await createHarness();
		const created = await ensureSetupToken(h.deps.db, h.dataDir);
		if (!created) throw new Error("expected a setup token on a fresh database");
		token = created;
	});
	afterAll(async () => {
		await h.close();
	});

	it("writes the one-time token with 0600 permissions and reports setup as needed", async () => {
		expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
		expect(await h.anon.setup.status()).toEqual({ needsSetup: true });
	});

	it("rejects a wrong token, a short password and a malformed email without creating anything", async () => {
		expect(await codeOf(() => h.anon.setup.complete(body("definitely-not-it")))).toBe("FORBIDDEN");
		expect(await codeOf(() => h.anon.setup.complete(body(token, { password: "short" })))).toBe(
			"BAD_REQUEST",
		);
		expect(await codeOf(() => h.anon.setup.complete(body(token, { email: "not-an-email" })))).toBe(
			"BAD_REQUEST",
		);
		expect(await h.db.db.select().from(user)).toHaveLength(0);
		expect(await h.anon.setup.status()).toEqual({ needsSetup: true });
	});

	it("completes once: creates owner and organization, signs in, audits, and removes the token", async () => {
		// Use the HTTP app so the session cookie can be inspected end to end.
		const res = await h.app.request("/api/trpc/setup.complete", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "http://localhost:4100" },
			body: JSON.stringify(body(token)),
		});
		expect(res.status).toBe(200);
		const cookie = res.headers.getSetCookie().find((c) => c.startsWith("wcws.session_token="));
		expect(cookie).toBeDefined();
		expect(cookie).toMatch(/HttpOnly/i);
		expect(cookie).toMatch(/SameSite=Strict/i);

		const me = await h.callerWith({ cookie: (cookie ?? "").split(";")[0] ?? "" }).me.get();
		expect(me.user.email).toBe("dana@example.com");
		expect(me.org).toMatchObject({
			name: "Northwind Platform",
			slug: "northwind-platform",
			role: "owner",
		});
		expect(me.permissions).toContain("organization:delete");
		expect(me.permissions).toContain("platform:backup");
		const orgs = await h.db.db.select().from(organization);
		expect(orgs.map((o) => [o.slug, o.isOperator])).toEqual([["northwind-platform", true]]);

		const audit = await h
			.callerWith({ cookie: (cookie ?? "").split(";")[0] ?? "" })
			.audit.list({ action: "auth.setup_completed" });
		expect(audit.items).toHaveLength(1);
		expect(existsSync(tokenPath())).toBe(false);
		expect(await h.anon.setup.status()).toEqual({ needsSetup: false });
	});

	it("is permanently closed afterwards, even with the old token", async () => {
		expect(
			await codeOf(() => h.anon.setup.complete(body(token, { email: "second@example.com" }))),
		).toBe("CONFLICT");
		expect(await ensureSetupToken(h.deps.db, h.dataDir)).toBeNull();
		expect(existsSync(tokenPath())).toBe(false);
		expect(await h.db.db.select().from(user)).toHaveLength(1);
	});
});

describe("first-run setup concurrency", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it("lets exactly one of several simultaneous attempts win", async () => {
		const token = (await ensureSetupToken(h.deps.db, h.dataDir)) ?? "";
		expect(readFileSync(join(h.dataDir, ".setup-token"), "utf8").trim()).toBe(token);
		const results = await Promise.all(
			["a", "b", "c", "d"].map((n) =>
				codeOf(() =>
					h.anon.setup.complete(
						body(token, { email: `${n}@example.com`, organizationName: `Org ${n}` }),
					),
				),
			),
		);
		expect(results.filter((r) => r === "OK")).toHaveLength(1);
		expect(results.filter((r) => r === "CONFLICT" || r === "FORBIDDEN")).toHaveLength(3);
		expect(await h.db.db.select().from(user)).toHaveLength(1);
	});

	it("rate limits repeated attempts from one address", async () => {
		const codes: string[] = [];
		for (let i = 0; i < 8; i++)
			codes.push(await codeOf(() => h.anon.setup.complete(body("wrong-token-value"))));
		expect(codes).toContain("TOO_MANY_REQUESTS");
	});
});
