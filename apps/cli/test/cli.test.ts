import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKeyring } from "@wcws/crypto";
import {
	appendAudit,
	auditLog,
	backupTarget,
	environment,
	githubApp,
	gitProvider,
	instanceSecret,
	organization,
	project,
	registry,
	secret,
	toEnvelope,
	useAuditKeyring,
	user,
	verifyAuditChain,
} from "@wcws/db";
import { createTestDb, postgresAvailable, type TestDb } from "@wcws/db/testing";
import { newId } from "@wcws/shared";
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

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

describe("argument parsing", () => {
	const env = {
		WCWS_DATA_DIR: "/tmp/wcws-cli-parse",
		DATABASE_URL: "postgres://u:p@127.0.0.1:1/x",
	};
	it("prints usage with --help and fails on missing or unknown commands", async () => {
		const help = capture();
		expect(await run(["--help"], help, env)).toBe(0);
		expect(help.lines.join("\n")).toContain("rotate-keys");

		const none = capture();
		expect(await run([], none, env)).toBe(2);
		const unknown = capture();
		expect(await run(["deploy-everything"], unknown, env)).toBe(2);
		expect(unknown.errors[0]).toContain("unknown command");
		const extra = capture();
		expect(await run(["doctor", "now"], extra, env)).toBe(2);
		const flag = capture();
		expect(await run(["--nope"], flag, env)).toBe(2);
	});
});

describe.skipIf(!available)("commands against a real database", () => {
	let t: TestDb;
	let dataDir: string;
	let env: Record<string, string>;

	beforeAll(async () => {
		t = await createTestDb();
		dataDir = mkdtempSync(join(tmpdir(), "wcws-cli-"));
		env = { WCWS_DATA_DIR: dataDir, DATABASE_URL: t.url, WCWS_PORT: String(await freePort()) };
	});
	afterAll(async () => {
		await t.drop();
		rmSync(dataDir, { recursive: true, force: true });
	});

	describe("setup-token", () => {
		it("prints a stable setup URL and stores the token 0600, until setup completes", async () => {
			const first = capture();
			expect(await run(["setup-token"], first, env)).toBe(0);
			const url = first.lines[0] ?? "";
			expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4100\/setup#token=[A-Za-z0-9_-]{20,}$/);
			expect(statSync(join(dataDir, ".setup-token")).mode & 0o777).toBe(0o600);
			const second = capture();
			await run(["setup-token"], second, env);
			expect(second.lines[0]).toBe(url);

			await t.db
				.insert(user)
				.values({ id: "usr_first", name: "Owner", email: "owner@example.com" });
			const closed = capture();
			expect(await run(["setup-token"], closed, env)).toBe(1);
			expect(closed.errors[0]).toContain("already complete");
			expect(existsSync(join(dataDir, ".setup-token"))).toBe(false);
			await t.db.delete(user).where(eq(user.id, "usr_first"));
		});
	});

	describe("audit-verify", () => {
		it("accepts an empty and a populated chain, and reports the broken position after tampering", async () => {
			const empty = capture();
			expect(await run(["audit-verify"], empty, env)).toBe(0);
			expect(empty.lines[0]).toContain("0 entries");

			for (let i = 0; i < 3; i++)
				await appendAudit(t.db, {
					organizationId: null,
					actorType: "system",
					action: "settings.update",
					metadata: { i },
				});
			const ok = capture();
			expect(await run(["audit-verify"], ok, env)).toBe(0);
			expect(ok.lines[0]).toContain("3 entries");

			await t.sql`alter table audit_log disable trigger audit_log_no_update_delete`;
			try {
				await t.sql`update audit_log set action = 'secret.reveal' where seq = 2`;
				const bad = capture();
				expect(await run(["audit-verify"], bad, env)).toBe(1);
				expect(bad.errors[0]).toContain("seq 2");
				await t.sql`update audit_log set action = 'settings.update' where seq = 2`;
			} finally {
				await t.sql`alter table audit_log enable trigger audit_log_no_update_delete`;
			}
			expect((await verifyAuditChain(t.db)).valid).toBe(true);
		});
	});

	describe("rotate-keys", () => {
		const orgId = newId("org");
		const ids = {
			secret: newId("sec"),
			registry: newId("reg"),
			git: newId("gpr"),
			backup: newId("bkp"),
			app: newId("gha"),
			appProvider: newId("gpr"),
		};

		beforeAll(async () => {
			const keyring = loadKeyring({ dir: join(dataDir, "keys") });
			expect(keyring.currentVersion).toBe(1);
			await t.db.insert(organization).values({ id: orgId, name: "Rotate", slug: "rotate" });
			const prj = newId("prj");
			const env = newId("env");
			await t.db.insert(project).values({ id: prj, organizationId: orgId, name: "p", slug: "p" });
			await t.db
				.insert(environment)
				.values({ id: env, organizationId: orgId, projectId: prj, name: "e", slug: "e" });
			const enc = (value: string, aad: string) => toEnvelope(keyring.encrypt(value, aad));
			await t.db.insert(secret).values({
				id: ids.secret,
				organizationId: orgId,
				environmentId: env,
				name: "S",
				value: enc("secret-value", `secret.value:${ids.secret}`),
			});
			await t.db.insert(registry).values({
				id: ids.registry,
				organizationId: orgId,
				name: "r",
				host: "ghcr.io",
				username: "u",
				password: enc("registry-pass", `registry.password:${ids.registry}`),
			});
			await t.db.insert(gitProvider).values({
				id: ids.git,
				organizationId: orgId,
				name: "g",
				kind: "github",
				token: enc("git-token", `git_provider.token:${ids.git}`),
				webhookSecret: enc("hook-secret", `git_provider.webhook_secret:${ids.git}`),
			});
			await t.db.insert(githubApp).values({
				id: ids.app,
				organizationId: orgId,
				appId: "4242",
				slug: "berth-rotate",
				name: "Berth rotate",
				clientId: "Iv1.rotate",
				htmlUrl: "https://github.com/apps/berth-rotate",
				privateKey: enc("app-pem", `github_app.private_key:${ids.app}`),
				clientSecret: enc("app-client", `github_app.client_secret:${ids.app}`),
				webhookSecret: enc("app-hook", `github_app.webhook_secret:${ids.app}`),
			});
			await t.db.insert(gitProvider).values({
				id: ids.appProvider,
				organizationId: orgId,
				name: "g-app",
				kind: "github",
				token: null,
				githubAppId: ids.app,
				installationId: "99",
				webhookSecret: enc("app-hook", `git_provider.webhook_secret:${ids.appProvider}`),
			});
			await t.db.insert(backupTarget).values({
				id: ids.backup,
				organizationId: orgId,
				name: "b",
				kind: "s3",
				accessKey: enc("AKIA123", `backup_target.access_key:${ids.backup}`),
				secretKey: enc("s3-secret", `backup_target.secret_key:${ids.backup}`),
			});
			await t.db
				.insert(instanceSecret)
				.values({ name: "ca_key", value: enc("pem-bytes", "instance_secret.value:ca_key") });
		});

		it("rewraps every secret column under the new key and keeps values intact", async () => {
			const out = capture();
			expect(await run(["rotate-keys"], out, env), out.errors.join()).toBe(0);
			expect(out.lines[0]).toContain("current version is now 2");
			expect(out.lines.join("\n")).toMatch(/secret\.value: 1 rewrapped/);
			expect(out.lines.join("\n")).toMatch(/git_provider\.webhook_secret: 2 rewrapped/);
			expect(out.lines.join("\n")).toMatch(/git_provider\.token: 1 rewrapped/);

			const keyring = loadKeyring({ dir: join(dataDir, "keys") });
			expect(keyring.currentVersion).toBe(2);
			const [s] = await t.db.select().from(secret).where(eq(secret.id, ids.secret));
			const [g] = await t.db.select().from(gitProvider).where(eq(gitProvider.id, ids.git));
			const [ca] = await t.db.select().from(instanceSecret);
			if (!s || !g?.token || !ca) throw new Error("rows missing");
			for (const v of [s.value, g.token, g.webhookSecret, ca.value]) {
				expect(keyring.needsRewrap(v)).toBe(false);
				expect(v.split(".")[1]).toBe("2");
			}
			expect(keyring.decrypt(s.value, `secret.value:${ids.secret}`)).toBe("secret-value");
			expect(keyring.decrypt(g.webhookSecret, `git_provider.webhook_secret:${ids.git}`)).toBe(
				"hook-secret",
			);
			const [app] = await t.db.select().from(githubApp).where(eq(githubApp.id, ids.app));
			const [appProvider] = await t.db
				.select()
				.from(gitProvider)
				.where(eq(gitProvider.id, ids.appProvider));
			expect(app?.privateKey.split(".")[1]).toBe("2");
			expect(keyring.decrypt(app?.privateKey ?? "", `github_app.private_key:${ids.app}`)).toBe(
				"app-pem",
			);
			// An app provider has no token; rotation skips the empty column instead of failing on it.
			expect(appProvider?.token).toBeNull();
			expect(appProvider?.webhookSecret.split(".")[1]).toBe("2");
			expect(keyring.decrypt(ca.value, "instance_secret.value:ca_key")).toBe("pem-bytes");
			expect(statSync(join(dataDir, "keys", "master.keys.json")).mode & 0o777).toBe(0o600);

			const entries = await t.db.select().from(auditLog);
			expect(
				entries.some((e) => (e.metadata as { scope?: string }).scope === "master-key-rotation"),
			).toBe(true);
			// The rotation entry was written with the keyed chain, so verifying needs the same master key.
			useAuditKeyring(loadKeyring({ dir: join(dataDir, "keys") }));
			try {
				const verified = await verifyAuditChain(t.db);
				expect(verified.valid).toBe(true);
				expect(verified.valid && verified.keyedFromSeq !== null).toBe(true);
			} finally {
				useAuditKeyring(null);
			}
		});

		it("is repeatable: a second rotation moves everything to version 3", async () => {
			expect(await run(["rotate-keys"], capture(), env)).toBe(0);
			const [s] = await t.db.select().from(secret).where(eq(secret.id, ids.secret));
			expect(s?.value.split(".")[1]).toBe("3");
		});

		it("aborts and rolls back everything when one value does not decrypt, never skipping it", async () => {
			const keyring = loadKeyring({ dir: join(dataDir, "keys") });
			// Bound to the wrong row context, so the rewrap cannot open it. instance_secret is the last
			// column processed, so earlier columns were already rewrapped inside the transaction.
			const foreign = keyring.encrypt("x", "instance_secret.value:someone-else");
			await t.sql`update instance_secret set value = ${foreign} where name = 'ca_key'`;
			const out = capture();
			expect(await run(["rotate-keys"], out, env)).toBe(1);
			expect(out.errors[0]).toContain("rotate-keys failed");
			const [s] = await t.db.select().from(secret).where(eq(secret.id, ids.secret));
			const [ca] = await t.db.select().from(instanceSecret);
			expect(s?.value.split(".")[1]).toBe("3");
			expect(ca?.value).toBe(foreign);
		});

		it("refuses to rotate when the master key comes from the environment", async () => {
			const out = capture();
			const code = await run(["rotate-keys"], out, {
				...env,
				WCWS_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
			});
			expect(code).toBe(1);
			expect(out.errors[0]).toContain("WCWS_SECRET_KEY");
		});
	});

	describe("doctor", () => {
		it("passes on a healthy setup and reports each check", async () => {
			loadKeyring({ dir: join(dataDir, "keys") });
			const out = capture();
			expect(await run(["doctor"], out, env)).toBe(0);
			const text = out.lines.join("\n");
			expect(text).toMatch(/ok\s+keyring/);
			expect(text).toMatch(/ok\s+database\s+postgres \d+/);
			expect(text).toMatch(/ok\s+migrations/);
			expect(text).toContain("all checks passed");
		});

		it("fails on loose key file permissions", async () => {
			const file = join(dataDir, "keys", "master.keys.json");
			chmodSync(file, 0o644);
			const out = capture();
			expect(await run(["doctor"], out, env)).toBe(1);
			expect(out.lines.join("\n")).toMatch(/fail\s+key file mode.*expected 600/);
			chmodSync(file, 0o600);
		});

		it("fails when the database is unreachable and when the API port is taken by something else", async () => {
			const out = capture();
			expect(
				await run(["doctor"], out, { ...env, DATABASE_URL: "postgres://wcws:x@127.0.0.1:1/none" }),
			).toBe(1);
			expect(out.lines.join("\n")).toMatch(/fail\s+database/);

			const blocker = createServer().listen(0, "127.0.0.1");
			await new Promise((r) => blocker.once("listening", r));
			const port = (blocker.address() as { port: number }).port;
			try {
				const busy = capture();
				expect(
					await run(["doctor"], busy, {
						...env,
						WCWS_PORT: String(port),
						WCWS_BASE_URL: `http://127.0.0.1:${port}`,
					}),
				).toBe(1);
				expect(busy.lines.join("\n")).toMatch(
					new RegExp(`fail\\s+port ${port}\\s+in use by something that is not the wcws api`),
				);
			} finally {
				blocker.close();
			}
		});

		it("fails with a clear message when no database is configured", async () => {
			const out = capture();
			expect(
				await run(["doctor"], out, {
					WCWS_DATA_DIR: mkdtempSync(join(tmpdir(), "wcws-cli-nodb-")),
				}),
			).toBe(1);
			expect(out.lines.join("\n")).toMatch(/fail\s+database.*DATABASE_URL/);
		});
	});
});
