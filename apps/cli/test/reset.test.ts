import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@wcws/crypto";
import {
	account,
	auditLog,
	member,
	organization,
	parsePasswordResetToken,
	passkey,
	passwordReset,
	session,
	twoFactor,
	user,
} from "@wcws/db";
import { createTestDb, postgresAvailable, type TestDb } from "@wcws/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/cli";
import type { Io } from "../src/io";

const available = await postgresAvailable();

function capture(): Io & { lines: string[]; errors: string[] } {
	const lines: string[] = [];
	const errors: string[] = [];
	return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

describe.skipIf(!available)("wcws reset-password and reset-2fa", () => {
	let t: TestDb;
	let dataDir: string;
	let env: Record<string, string>;

	const addUser = async (id: string, email: string, withPassword = true) => {
		await t.db.insert(user).values({ id, name: id, email });
		if (withPassword) {
			await t.db.insert(account).values({
				id: `acc_${id}`,
				accountId: id,
				providerId: "credential",
				userId: id,
				password: "hash",
			});
		}
	};

	beforeAll(async () => {
		t = await createTestDb();
		dataDir = mkdtempSync(join(tmpdir(), "wcws-cli-reset-"));
		env = {
			WCWS_DATA_DIR: dataDir,
			DATABASE_URL: t.url,
			WCWS_BASE_URL: "https://berth.example.com",
		};
		await t.db.insert(organization).values({ id: "org_one", name: "Acme", slug: "acme" });
		await addUser("usr_owner", "owner@example.com");
		await t.db
			.insert(member)
			.values({ id: "mem_1", organizationId: "org_one", userId: "usr_owner", role: "owner" });
		await addUser("usr_sso", "sso@example.com", false);
	});
	afterAll(async () => {
		await t.drop();
		rmSync(dataDir, { recursive: true, force: true });
	});

	describe("reset-password", () => {
		it("needs --email", async () => {
			const out = capture();
			expect(await run(["reset-password"], out, env)).toBe(1);
			expect(out.errors[0]).toContain("--email");
		});

		it("fails for an unknown account and for an account without a password", async () => {
			const unknown = capture();
			expect(await run(["reset-password", "--email", "nobody@example.com"], unknown, env)).toBe(1);
			expect(unknown.errors[0]).toContain("No account");
			const sso = capture();
			expect(await run(["reset-password", "--email", "sso@example.com"], sso, env)).toBe(1);
			expect(sso.errors[0]).toContain("single sign-on");
			expect(await t.db.select().from(passwordReset)).toHaveLength(0);
		});

		it("prints a one-time link for an owner, stores only a hash for 30 minutes and audits it as the system", async () => {
			const out = capture();
			const before = Date.now();
			expect(
				await run(["reset-password", "--email", "Owner@Example.com"], out, env),
				out.errors.join(),
			).toBe(0);
			expect(out.lines).toHaveLength(1);
			const link = out.lines[0] ?? "";
			expect(link.startsWith("https://berth.example.com/reset-password#token=")).toBe(true);
			const token = link.split("#token=")[1] ?? "";
			const parsed = parsePasswordResetToken(token);
			expect(parsed).not.toBeNull();

			const rows = await t.db
				.select()
				.from(passwordReset)
				.where(eq(passwordReset.userId, "usr_owner"));
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				issuedVia: "cli",
				issuedBy: null,
				usedAt: null,
				invalidatedAt: null,
				tokenHash: sha256Hex(parsed?.secret ?? ""),
			});
			const ttl = (rows[0]?.expiresAt.getTime() ?? 0) - before;
			expect(ttl).toBeGreaterThan(29 * 60_000);
			expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);

			const audit = await t.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "auth.password_reset_issue"));
			expect(audit).toHaveLength(1);
			expect(audit[0]).toMatchObject({
				actorType: "system",
				actorLabel: "wcws cli",
				organizationId: "org_one",
				resourceId: "usr_owner",
			});
			expect(audit[0]?.metadata).toMatchObject({ via: "cli", ttlMinutes: 30 });
			expect(JSON.stringify(audit)).not.toContain(parsed?.secret ?? "unreachable");
			expect(JSON.stringify(rows)).not.toContain(parsed?.secret ?? "unreachable");
		});

		it("invalidates the earlier link when a new one is printed", async () => {
			const out = capture();
			expect(await run(["reset-password", "--email", "owner@example.com"], out, env)).toBe(0);
			const rows = await t.db
				.select()
				.from(passwordReset)
				.where(eq(passwordReset.userId, "usr_owner"));
			expect(rows).toHaveLength(2);
			expect(rows.filter((r) => r.invalidatedAt === null && r.usedAt === null)).toHaveLength(1);
		});
	});

	describe("reset-2fa", () => {
		const enrol = async () => {
			await t.db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, "usr_owner"));
			await t.db
				.insert(twoFactor)
				.values({ id: "tf_1", userId: "usr_owner", secret: "s", backupCodes: "b" });
			await t.db.insert(passkey).values({
				id: "pk_1",
				userId: "usr_owner",
				publicKey: "k",
				credentialID: "c",
				counter: 0,
				deviceType: "singleDevice",
				backedUp: false,
			});
			await t.db.insert(session).values({
				id: "ses_1",
				token: "tok",
				userId: "usr_owner",
				expiresAt: new Date(Date.now() + 60_000),
			});
		};

		it("refuses without --yes and changes nothing", async () => {
			await enrol();
			const out = capture();
			expect(await run(["reset-2fa", "--email", "owner@example.com"], out, env)).toBe(1);
			expect(out.errors[0]).toContain("--yes");
			expect((await t.db.select().from(twoFactor)).length).toBe(1);
			expect(
				(await t.db.select().from(user).where(eq(user.id, "usr_owner")))[0]?.twoFactorEnabled,
			).toBe(true);
		});

		it("needs --email and an existing account", async () => {
			const noEmail = capture();
			expect(await run(["reset-2fa", "--yes"], noEmail, env)).toBe(1);
			expect(noEmail.errors[0]).toContain("--email");
			const unknown = capture();
			expect(await run(["reset-2fa", "--email", "nobody@example.com", "--yes"], unknown, env)).toBe(
				1,
			);
			expect(unknown.errors[0]).toContain("No account");
		});

		it("turns two-factor off with --yes, keeps the password, passkeys and sessions, and audits it", async () => {
			const out = capture();
			expect(
				await run(["reset-2fa", "--email", "owner@example.com", "--yes"], out, env),
				out.errors.join(),
			).toBe(0);
			expect(out.lines[0]).toContain("off for owner@example.com");
			expect(await t.db.select().from(twoFactor)).toHaveLength(0);
			expect(
				(await t.db.select().from(user).where(eq(user.id, "usr_owner")))[0]?.twoFactorEnabled,
			).toBe(false);
			expect(await t.db.select().from(passkey)).toHaveLength(1);
			expect(await t.db.select().from(account).where(eq(account.userId, "usr_owner"))).toHaveLength(
				1,
			);
			expect(await t.db.select().from(session)).toHaveLength(1);
			const audit = await t.db.select().from(auditLog).where(eq(auditLog.action, "auth.2fa_reset"));
			expect(audit).toHaveLength(1);
			expect(audit[0]).toMatchObject({
				actorType: "system",
				actorLabel: "wcws cli",
				organizationId: "org_one",
				resourceId: "usr_owner",
			});
		});

		it("says so and writes no audit entry when two-factor was not on", async () => {
			const out = capture();
			expect(await run(["reset-2fa", "--email", "owner@example.com", "--yes"], out, env)).toBe(0);
			expect(out.lines[0]).toContain("was not turned on");
			expect(
				await t.db.select().from(auditLog).where(eq(auditLog.action, "auth.2fa_reset")),
			).toHaveLength(1);
		});
	});
});
