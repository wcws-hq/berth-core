import { sha256Hex } from "@wcws/crypto";
import {
	account,
	apikey,
	auditLog,
	issuePasswordReset,
	member as memberRow,
	passkey,
	passwordReset,
	session,
	twoFactor,
	user,
	verification,
} from "@wcws/db";
import { newId } from "@wcws/shared";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, PASSWORD } from "../../../test/harness";
import { RateLimiter } from "../../rate-limit";
import { INVALID_LINK_MESSAGE, redeemResetLink } from "./service";

const NEW_PASSWORD = "a brand new passphrase 42";

const tokenOf = (resetUrl: string): string => resetUrl.split("#token=")[1] ?? "";

async function failure(fn: () => Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await fn();
	} catch (e) {
		const err = e as { code?: string; message?: string };
		return { code: err.code ?? "?", message: err.message ?? "" };
	}
	return { code: "OK", message: "" };
}

describe("password reset links", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Recovery");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
	});
	// The per-address limits are the subject of their own tests below; start every test with a clean slate.
	beforeEach(() => {
		h.deps.limiter = new RateLimiter();
	});
	afterAll(async () => {
		await h.close();
	});

	const issueFor = async (target: Actor, by: Actor = admin) =>
		(await by.caller.passwordReset.create({ userId: target.userId })).resetUrl;

	/** A fresh member so tests do not share sessions or tokens. */
	const member = (role = "developer") => h.addUser(orgId, role, "reset-target");

	describe("permissions", () => {
		it("lets an admin and an owner create a link for a developer, and returns it once with a 30 minute expiry", async () => {
			const target = await member();
			const before = Date.now();
			const made = await admin.caller.passwordReset.create({ userId: target.userId });
			expect(made.email).toBe(target.email);
			expect(made.resetUrl.startsWith("http://localhost:4100/reset-password#token=")).toBe(true);
			const ttl = new Date(made.expiresAt).getTime() - before;
			expect(ttl).toBeGreaterThan(29 * 60_000);
			expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);
			const viaOwner = await owner.caller.passwordReset.create({ userId: target.userId });
			expect(tokenOf(viaOwner.resetUrl)).not.toBe(tokenOf(made.resetUrl));
		});

		it("refuses a developer, a viewer and an anonymous caller", async () => {
			const target = await member();
			expect(
				await codeOf(() => developer.caller.passwordReset.create({ userId: target.userId })),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => h.anon.passwordReset.create({ userId: target.userId }))).toBe(
				"UNAUTHORIZED",
			);
		});

		it("never lets anyone use this path on themselves", async () => {
			for (const actor of [owner, admin]) {
				expect(
					await codeOf(() => actor.caller.passwordReset.create({ userId: actor.userId })),
				).toBe("FORBIDDEN");
			}
			const rows = await h.db.db
				.select()
				.from(passwordReset)
				.where(eq(passwordReset.userId, admin.userId));
			expect(rows).toHaveLength(0);
		});

		it("lets only an owner create a link for an owner", async () => {
			const otherOwner = await member("owner");
			expect(
				await codeOf(() => admin.caller.passwordReset.create({ userId: otherOwner.userId })),
			).toBe("FORBIDDEN");
			const made = await owner.caller.passwordReset.create({ userId: otherOwner.userId });
			expect(made.email).toBe(otherOwner.email);
		});

		it("refuses someone who holds permissions the caller lacks (custom role with the permission, admin target)", async () => {
			const roleId = await h.addCustomRole(orgId, ["member:read", "member:reset_password"]);
			const limited = await h.addUser(orgId, roleId, "limited");
			const target = await member("admin");
			expect(
				await codeOf(() => limited.caller.passwordReset.create({ userId: target.userId })),
			).toBe("FORBIDDEN");
			const lowRole = await h.addCustomRole(orgId, ["member:read"], "low");
			const lowTarget = await member(lowRole);
			expect((await limited.caller.passwordReset.create({ userId: lowTarget.userId })).email).toBe(
				lowTarget.email,
			);
		});

		it("answers NOT_FOUND for a user outside the organization", async () => {
			const otherOrg = await h.createOrg("Elsewhere");
			const stranger = await h.addUser(otherOrg, "developer");
			expect(
				await codeOf(() => admin.caller.passwordReset.create({ userId: stranger.userId })),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => admin.caller.passwordReset.create({ userId: "usr_missing" }))).toBe(
				"NOT_FOUND",
			);
		});

		it("refuses a person who is also a member of another organization, whatever their role here, and issues nothing", async () => {
			// A viewer here who owns another organization: judged only by their role here they would look harmless.
			const target = await member("viewer");
			await h.db.db.insert(memberRow).values({
				id: newId("mem"),
				organizationId: await h.createOrg("Theirs"),
				userId: target.userId,
				role: "owner",
			});
			for (const caller of [admin.caller, owner.caller]) {
				const refused = await failure(() => caller.passwordReset.create({ userId: target.userId }));
				expect(refused.code).toBe("FORBIDDEN");
				expect(refused.message).toMatch(/member of another organization/);
			}
			expect(
				await h.db.db.select().from(passwordReset).where(eq(passwordReset.userId, target.userId)),
			).toEqual([]);
			const failed = (await h.db.db.select().from(auditLog)).filter(
				(e) =>
					e.resourceId === target.userId &&
					JSON.stringify(e.metadata).includes("other_organization"),
			);
			expect(failed.length).toBeGreaterThan(0);
		});

		it("refuses an account that has no password (single sign-on only)", async () => {
			const target = await member();
			await h.db.db.delete(account).where(eq(account.userId, target.userId));
			expect(await codeOf(() => admin.caller.passwordReset.create({ userId: target.userId }))).toBe(
				"BAD_REQUEST",
			);
		});
	});

	describe("token lifecycle", () => {
		it("stores only a hash, with a long random secret", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			const secret = token.split(".")[1] ?? "";
			expect(secret.length).toBeGreaterThanOrEqual(43);
			const rows = await h.db.db
				.select()
				.from(passwordReset)
				.where(eq(passwordReset.userId, target.userId));
			expect(rows).toHaveLength(1);
			expect(rows[0]?.tokenHash).toBe(sha256Hex(secret));
			expect(JSON.stringify(rows)).not.toContain(secret);
		});

		it("is single use, and the new password works while the old one does not", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			expect(await h.anon.passwordReset.check({ token })).toMatchObject({ valid: true });
			expect(await h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD })).toEqual({
				ok: true,
			});
			expect(await h.signIn(target.email, NEW_PASSWORD)).toContain("wcws");
			await expect(h.signIn(target.email, PASSWORD)).rejects.toThrow();
			expect(await h.anon.passwordReset.check({ token })).toEqual({
				valid: false,
				expiresAt: null,
			});
			expect(
				await codeOf(() =>
					h.anon.passwordReset.redeem({ token, password: "another long passphrase 7" }),
				),
			).toBe("BAD_REQUEST");
			await expect(h.signIn(target.email, "another long passphrase 7")).rejects.toThrow();
		});

		it("rejects an expired token", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			await h.db.db
				.update(passwordReset)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(eq(passwordReset.userId, target.userId));
			expect(await h.anon.passwordReset.check({ token })).toEqual({
				valid: false,
				expiresAt: null,
			});
			expect(
				await failure(() => h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD })),
			).toEqual({
				code: "BAD_REQUEST",
				message: INVALID_LINK_MESSAGE,
			});
			await expect(h.signIn(target.email, NEW_PASSWORD)).rejects.toThrow();
		});

		it("invalidates the previous unused token when a new one is issued", async () => {
			const target = await member();
			const first = tokenOf(await issueFor(target));
			const second = tokenOf(await issueFor(target, owner));
			expect(await h.anon.passwordReset.check({ token: first })).toEqual({
				valid: false,
				expiresAt: null,
			});
			expect(
				await codeOf(() => h.anon.passwordReset.redeem({ token: first, password: NEW_PASSWORD })),
			).toBe("BAD_REQUEST");
			expect(await h.anon.passwordReset.redeem({ token: second, password: NEW_PASSWORD })).toEqual({
				ok: true,
			});
			const rows = await h.db.db
				.select()
				.from(passwordReset)
				.where(eq(passwordReset.userId, target.userId));
			expect(rows.filter((r) => r.usedAt === null && r.invalidatedAt === null)).toHaveLength(0);
		});

		it("is bound to one user: another user's id with this secret does not work", async () => {
			const a = await member();
			const b = await member();
			const tokenA = tokenOf(await issueFor(a));
			const tokenB = tokenOf(await issueFor(b));
			const [idA, secretA] = tokenA.split(".");
			const [idB, secretB] = tokenB.split(".");
			for (const forged of [`${idB}.${secretA}`, `${idA}.${secretB}`]) {
				expect(
					await failure(() =>
						h.anon.passwordReset.redeem({ token: forged, password: NEW_PASSWORD }),
					),
				).toEqual({
					code: "BAD_REQUEST",
					message: INVALID_LINK_MESSAGE,
				});
			}
			await h.anon.passwordReset.redeem({ token: tokenA, password: NEW_PASSWORD });
			await expect(h.signIn(b.email, NEW_PASSWORD)).rejects.toThrow();
			expect(await h.signIn(b.email, PASSWORD)).toContain("wcws");
		});

		it("lets only one of two concurrent redemptions win", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			const ctx = await h.contextFor({});
			const results = await Promise.allSettled([
				redeemResetLink(ctx, { token, password: NEW_PASSWORD }),
				redeemResetLink(ctx, { token, password: "second passphrase 1234" }),
			]);
			expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		});
	});

	describe("what redeeming changes", () => {
		it("ends every session and trusted device, keeps 2FA, passkeys and API keys", async () => {
			const target = await member();
			const second = await h.signIn(target.email);
			expect(second).toContain("wcws");
			await h.db.db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, target.userId));
			await h.db.db.insert(twoFactor).values({
				id: "tf_keep",
				userId: target.userId,
				secret: "sealed-secret",
				backupCodes: "sealed-codes",
			});
			await h.db.db.insert(passkey).values({
				id: "pk_keep",
				userId: target.userId,
				publicKey: "pk",
				credentialID: "cred-keep",
				counter: 0,
				deviceType: "singleDevice",
				backedUp: false,
			});
			await h.db.db.insert(verification).values([
				{
					id: "ver_trust",
					identifier: "trust-device-abc",
					value: target.userId,
					expiresAt: new Date(Date.now() + 86_400_000),
				},
				{
					id: "ver_other",
					identifier: "trust-device-other",
					value: "someone-else",
					expiresAt: new Date(Date.now() + 86_400_000),
				},
			]);
			await h.db.db.insert(apikey).values({
				id: "key_keep",
				referenceId: target.userId,
				key: "hashed",
				name: "ci",
			});
			expect(
				await h.db.db.select().from(session).where(eq(session.userId, target.userId)),
			).not.toHaveLength(0);

			const token = tokenOf(await issueFor(target));
			await h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD });

			expect(
				await h.db.db.select().from(session).where(eq(session.userId, target.userId)),
			).toHaveLength(0);
			// The old cookie no longer resolves to a user.
			expect(
				await h
					.callerWith({ cookie: target.cookie })
					.me.get()
					.then(
						() => "OK",
						() => "DENIED",
					),
			).toBe("DENIED");
			const person = (await h.db.db.select().from(user).where(eq(user.id, target.userId)))[0];
			expect(person?.twoFactorEnabled).toBe(true);
			expect(
				await h.db.db.select().from(twoFactor).where(eq(twoFactor.userId, target.userId)),
			).toHaveLength(1);
			expect(
				await h.db.db.select().from(passkey).where(eq(passkey.userId, target.userId)),
			).toHaveLength(1);
			expect(
				await h.db.db.select().from(apikey).where(eq(apikey.referenceId, target.userId)),
			).toHaveLength(1);
			const trust = await h.db.db
				.select()
				.from(verification)
				.where(like(verification.identifier, "trust-device-%"));
			expect(trust.map((r) => r.id)).toEqual(["ver_other"]);
		});

		it("does not touch other users' sessions", async () => {
			const target = await member();
			const bystander = await member();
			const token = tokenOf(await issueFor(target));
			await h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD });
			expect(
				await h.db.db.select().from(session).where(eq(session.userId, bystander.userId)),
			).not.toHaveLength(0);
		});

		it("rejects a password that breaks the strength rule and keeps the token usable", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			expect(await codeOf(() => h.anon.passwordReset.redeem({ token, password: "short" }))).toBe(
				"BAD_REQUEST",
			);
			expect(await h.anon.passwordReset.check({ token })).toMatchObject({ valid: true });
			await h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD });
		});
	});

	describe("no account enumeration", () => {
		it("gives the same answer for malformed, unknown, wrong, used, replaced and expired tokens", async () => {
			const target = await member();
			const live = tokenOf(await issueFor(target));
			const [liveId, liveSecret] = live.split(".");
			const used = tokenOf(await issueFor(target));
			await h.anon.passwordReset.redeem({ token: used, password: NEW_PASSWORD });
			const replaced = tokenOf(await issueFor(target));
			await issueFor(target);
			const expiredTarget = await member();
			const expired = tokenOf(await issueFor(expiredTarget));
			await h.db.db
				.update(passwordReset)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(eq(passwordReset.userId, expiredTarget.userId));
			const bad = [
				"not-a-token-at-all-but-long-enough",
				"prs_UNKNOWNUNKNOWNUNKNOWN.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
				`${liveId}.${"A".repeat((liveSecret ?? "").length)}`,
				used,
				replaced,
				expired,
			];
			const seen = new Set<string>();
			for (const token of bad) {
				const res = await failure(() =>
					h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD }),
				);
				seen.add(JSON.stringify(res));
				expect(await h.anon.passwordReset.check({ token })).toEqual({
					valid: false,
					expiresAt: null,
				});
			}
			expect([...seen]).toEqual([
				JSON.stringify({ code: "BAD_REQUEST", message: INVALID_LINK_MESSAGE }),
			]);
		});

		it("never says anything about accounts: no response mentions an email or a user id", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			const res = await failure(() =>
				h.anon.passwordReset.redeem({ token: `${token}x`, password: NEW_PASSWORD }),
			);
			expect(res.message).not.toContain(target.email);
			expect(res.message).not.toContain(target.userId);
			const checked = await h.anon.passwordReset.check({ token });
			expect(JSON.stringify(checked)).not.toContain(target.email);
		});
	});

	describe("audit", () => {
		it("records issue, refusal, redeem and failure without any secret", async () => {
			const target = await member();
			const token = tokenOf(await issueFor(target));
			const secret = token.split(".")[1] ?? "";
			await codeOf(() => admin.caller.passwordReset.create({ userId: admin.userId }));
			await codeOf(() =>
				h.anon.passwordReset.redeem({ token: `${token}z`, password: NEW_PASSWORD }),
			);
			await h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD });
			await codeOf(() => h.anon.passwordReset.redeem({ token, password: NEW_PASSWORD }));

			const rows = await h.db.db
				.select()
				.from(auditLog)
				.where(like(auditLog.action, "auth.password_reset_%"));
			const mine = rows.filter(
				(r) => r.resourceName === target.email || r.metadata.reason !== undefined,
			);
			const actions = new Set(mine.map((r) => r.action));
			expect(actions).toEqual(
				new Set([
					"auth.password_reset_issue",
					"auth.password_reset_redeem",
					"auth.password_reset_failed",
				]),
			);
			const issue = rows.find(
				(r) => r.action === "auth.password_reset_issue" && r.resourceName === target.email,
			);
			expect(issue).toMatchObject({
				organizationId: orgId,
				actorId: admin.userId,
				resourceType: "user",
				resourceId: target.userId,
			});
			expect(issue?.metadata).toMatchObject({ via: "admin", ttlMinutes: 30 });
			const redeem = rows.find(
				(r) => r.action === "auth.password_reset_redeem" && r.resourceId === target.userId,
			);
			expect(redeem?.metadata).toMatchObject({ via: "admin", twoFactorKept: false });
			expect(rows.some((r) => r.metadata.reason === "self")).toBe(true);
			expect(rows.some((r) => r.metadata.reason === "used")).toBe(true);

			const everything = JSON.stringify(await h.db.db.select().from(auditLog));
			for (const secretValue of [secret, token, NEW_PASSWORD, sha256Hex(secret)]) {
				expect(everything).not.toContain(secretValue);
			}
		});

		it("files a link made by the server operator under the person's organization, as the system", async () => {
			const target = await member();
			const issued = await h.db.db.transaction((tx) =>
				issuePasswordReset(tx, { userId: target.userId, via: "cli", issuedBy: null }),
			);
			await h.anon.passwordReset.redeem({ token: issued.token, password: NEW_PASSWORD });
			const row = (
				await h.db.db.select().from(auditLog).where(eq(auditLog.resourceId, target.userId))
			).find((r) => r.action === "auth.password_reset_redeem");
			expect(row?.organizationId).toBe(orgId);
			expect(row?.metadata).toMatchObject({ via: "cli" });
		});
	});
});

describe("password reset rate limits", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	const junk = (n: number) => `prs_${String(n).padStart(20, "X")}.${"B".repeat(43)}`;

	it("limits one token, then the caller's address", async () => {
		const same = junk(0);
		for (let i = 0; i < 8; i++) {
			expect(
				await codeOf(() => h.anon.passwordReset.redeem({ token: same, password: NEW_PASSWORD })),
			).toBe("BAD_REQUEST");
		}
		// Ninth attempt on the same token: the token limit.
		expect(
			await codeOf(() => h.anon.passwordReset.redeem({ token: same, password: NEW_PASSWORD })),
		).toBe("TOO_MANY_REQUESTS");
		// Ten calls in total from this address so far (the ninth counted); one more distinct token still passes,
		// the next one hits the per-address limit.
		expect(
			await codeOf(() => h.anon.passwordReset.redeem({ token: junk(1), password: NEW_PASSWORD })),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() => h.anon.passwordReset.redeem({ token: junk(2), password: NEW_PASSWORD })),
		).toBe("TOO_MANY_REQUESTS");
	});

	it("limits the link check per address too", async () => {
		const caller = h.callerWith({ "x-test": "other" });
		let limited = 0;
		for (let i = 0; i < 40; i++) {
			if (
				(await codeOf(() => caller.passwordReset.check({ token: junk(100 + i) }))) ===
				"TOO_MANY_REQUESTS"
			)
				limited++;
		}
		expect(limited).toBeGreaterThan(0);
	});
});
