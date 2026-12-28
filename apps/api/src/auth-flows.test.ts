import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type Actor,
	BASE_URL,
	createHarness,
	type Harness,
	PASSWORD,
	readJson,
} from "../test/harness";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input: string): Buffer {
	let bits = "";
	for (const ch of input.replace(/=+$/, "").toUpperCase())
		bits += B32.indexOf(ch).toString(2).padStart(5, "0");
	const bytes: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8)
		bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
	return Buffer.from(bytes);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), enough to complete a real enrolment. */
function totp(secretBase32: string, now = Date.now()): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
	const hmac = createHmac("sha1", base32Decode(secretBase32)).update(counter).digest();
	const offset = (hmac[hmac.length - 1] ?? 0) & 0xf;
	const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
	return String(code).padStart(6, "0");
}

const cookiesOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.filter((c): c is string => Boolean(c) && !c?.endsWith("="))
		.join("; ");

describe("Better Auth plugins against our schema", () => {
	let h: Harness;
	let owner: Actor;

	beforeAll(async () => {
		h = await createHarness();
		owner = await h.addUser(await h.createOrg("Auth flows"), "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	const post = (path: string, body: unknown, cookie: string) =>
		h.app.request(`/api/auth${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE_URL, cookie },
			body: JSON.stringify(body),
		});

	it("enrols TOTP, then requires it at the next sign-in, auditing both", async () => {
		const enable = await post("/two-factor/enable", { password: PASSWORD }, owner.cookie);
		expect(enable.status).toBe(200);
		const { totpURI, backupCodes } = await readJson<{ totpURI: string; backupCodes: string[] }>(
			enable,
		);
		expect(backupCodes.length).toBeGreaterThan(0);
		const secret = new URL(totpURI).searchParams.get("secret") ?? "";
		expect(secret).not.toBe("");

		const wrong = await post("/two-factor/verify-totp", { code: "000000" }, owner.cookie);
		expect(wrong.status).toBeGreaterThanOrEqual(400);
		const verify = await post("/two-factor/verify-totp", { code: totp(secret) }, owner.cookie);
		expect(verify.status).toBe(200);
		// Enabling 2FA issues a fresh session; the pre-enrolment cookie is no longer valid.
		const upgraded = h.callerWith({ cookie: cookiesOf(verify) });
		expect((await upgraded.me.get()).user.twoFactorEnabled).toBe(true);
		expect((await upgraded.audit.list({ action: "auth.2fa_enabled" })).items).toHaveLength(1);

		const login = await post("/sign-in/email", { email: owner.email, password: PASSWORD }, "");
		expect(login.status).toBe(200);
		expect((await readJson<{ twoFactorRedirect?: boolean }>(login)).twoFactorRedirect).toBe(true);
		expect(
			login.headers
				.getSetCookie()
				.some((c) => c.startsWith("wcws.session_token=") && !c.startsWith("wcws.session_token=;")),
		).toBe(false);

		const second = await post(
			"/two-factor/verify-totp",
			{ code: totp(secret, Date.now() + 30_000) },
			cookiesOf(login),
		);
		expect(second.status).toBe(200);
		expect(second.headers.getSetCookie().some((c) => c.startsWith("wcws.session_token="))).toBe(
			true,
		);
	});

	it("reads the passkey table through the adapter", async () => {
		const user = await h.addUser(owner.orgId, "viewer", "passkey-user");
		const list = await h.app.request("/api/auth/passkey/list-user-passkeys", {
			headers: { cookie: user.cookie },
		});
		expect(list.status).toBe(200);
		expect(await readJson<unknown[]>(list)).toEqual([]);
		const options = await h.app.request("/api/auth/passkey/generate-register-options", {
			headers: { cookie: user.cookie },
		});
		expect(options.status).toBe(200);
		const body = await readJson<{ rp: { id: string }; challenge: string }>(options);
		expect(body.rp.id).toBe("localhost");
		expect(body.challenge.length).toBeGreaterThan(10);
	});

	it("lists and revokes sessions and signs out with an audit entry", async () => {
		const fresh = await h.addUser(owner.orgId, "viewer", "leaver-session");
		const sessions = await h.app.request("/api/auth/list-sessions", {
			headers: { cookie: fresh.cookie },
		});
		expect(sessions.status).toBe(200);
		expect((await readJson<unknown[]>(sessions)).length).toBeGreaterThan(0);
		const out = await post("/sign-out", {}, fresh.cookie);
		expect(out.status).toBe(200);
		const after = await h.app.request("/api/trpc/me.get", { headers: { cookie: fresh.cookie } });
		expect(after.status).toBe(401);
		const auditor = await h.addUser(owner.orgId, "admin", "auditor");
		expect(
			(await auditor.caller.audit.list({ action: "auth.logout" })).items.length,
		).toBeGreaterThan(0);
	});
});

describe("per-account brute-force limits", () => {
	let h: Harness;
	let org: string;
	let hop = 0;

	beforeAll(async () => {
		// Behind a trusted proxy each request can come from a different address, like a botnet.
		h = await createHarness({ WCWS_TRUST_PROXY: "true" });
		org = await h.createOrg("Brute force");
	});
	afterAll(async () => {
		await h.close();
	});

	const post = (path: string, body: unknown, cookie = "") =>
		h.app.request(`/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: BASE_URL,
				cookie,
				"x-forwarded-for": `10.${Math.floor(++hop / 250)}.${hop % 250}.7`,
			},
			body: JSON.stringify(body),
		});

	it("does not let one address lock the real owner out: bad guesses from elsewhere never stop a correct sign-in", async () => {
		const victim = await h.addUser(org, "viewer", "victim");
		const from = (address: string, password: string) =>
			h.app.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: BASE_URL,
					"x-forwarded-for": address,
				},
				body: JSON.stringify({ email: victim.email, password }),
			});
		// Many wrong guesses from the attacker's address (kept under the per-minute request limit).
		for (let i = 0; i < 8; i++)
			expect((await from("198.51.100.10", `wrong-${i}`)).status).toBe(401);
		// The owner, from their own address, signs in at once.
		expect((await from("203.0.113.20", PASSWORD)).status).toBe(200);
		// Correct sign-ins do not count against anyone.
		for (let i = 0; i < 3; i++) expect((await from("203.0.113.20", PASSWORD)).status).toBe(200);
	});

	it("locks the account after repeated wrong second-factor codes, across new challenges", async () => {
		const user = await h.addUser(org, "viewer", "totp-target");
		const enable = await post("/two-factor/enable", { password: PASSWORD }, user.cookie);
		const { totpURI } = await readJson<{ totpURI: string }>(enable);
		const secret = new URL(totpURI).searchParams.get("secret") ?? "";
		const verified = await post("/two-factor/verify-totp", { code: totp(secret) }, user.cookie);
		expect(verified.status).toBe(200);

		const codes: number[] = [];
		for (let i = 0; i < 7; i++) {
			const login = await post("/sign-in/email", { email: user.email, password: PASSWORD });
			expect((await readJson<{ twoFactorRedirect?: boolean }>(login)).twoFactorRedirect).toBe(true);
			const wrong = await post("/two-factor/verify-totp", { code: "000000" }, cookiesOf(login));
			codes.push(wrong.status);
		}
		expect(codes.slice(0, 5).every((s) => s === 401)).toBe(true);
		expect(codes.slice(5)).toEqual([429, 429]);

		// Even the right code is refused while the account is locked.
		const login = await post("/sign-in/email", { email: user.email, password: PASSWORD });
		const right = await post(
			"/two-factor/verify-totp",
			{ code: totp(secret, Date.now() + 30_000) },
			cookiesOf(login),
		);
		expect(right.status).toBe(429);
	});

	it("ends the other sessions when the password is changed with revokeOtherSessions", async () => {
		const user = await h.addUser(org, "viewer", "changes-password");
		const otherCookie = await h.signIn(user.email);
		const change = await post(
			"/change-password",
			{ currentPassword: PASSWORD, newPassword: `${PASSWORD} again`, revokeOtherSessions: true },
			user.cookie,
		);
		expect(change.status).toBe(200);
		const stale = await h.app.request("/api/trpc/me.get", { headers: { cookie: otherCookie } });
		expect(stale.status).toBe(401);
		const current = await h.app.request("/api/trpc/me.get", {
			headers: { cookie: cookiesOf(change) },
		});
		expect(current.status).toBe(200);
	});
});
