import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certSha256Fingerprint, createCertificateAuthority, sha256Hex } from "@wcws/crypto";
import { auditLog, enrollToken, instanceSetting, organization } from "@wcws/db";
import { createTestDb, postgresAvailable, type TestDb } from "@wcws/db/testing";
import { JOIN_TOKEN_PREFIX, JoinTokenPayloadSchema } from "@wcws/shared";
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

describe.skipIf(!available)("wcws enroll-token", () => {
	let t: TestDb;
	let dataDir: string;
	let env: Record<string, string>;
	let caPem: string;

	beforeAll(async () => {
		t = await createTestDb();
		dataDir = mkdtempSync(join(tmpdir(), "wcws-cli-enroll-"));
		env = {
			WCWS_DATA_DIR: dataDir,
			DATABASE_URL: t.url,
			WCWS_GATEWAY_URL: "https://control.example.com:4443",
		};
		caPem = (await createCertificateAuthority({ commonName: "Test CA" })).certPem;
	});
	afterAll(async () => {
		await t.drop();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("validates its arguments", async () => {
		const noName = capture();
		expect(await run(["enroll-token", "--runtime", "docker"], noName, env)).toBe(1);
		expect(noName.errors[0]).toContain("--name");
		const noRuntime = capture();
		expect(await run(["enroll-token", "--name", "n"], noRuntime, env)).toBe(1);
		expect(noRuntime.errors[0]).toContain("--runtime");
		const badRuntime = capture();
		expect(await run(["enroll-token", "--name", "n", "--runtime", "podman"], badRuntime, env)).toBe(
			1,
		);
	});

	it("fails clearly when no organization exists yet", async () => {
		const out = capture();
		expect(await run(["enroll-token", "--name", "n", "--runtime", "docker"], out, env)).toBe(1);
		expect(out.errors[0]).toContain("No organization exists yet");
		expect(out.lines).toEqual([]);
	});

	it("fails clearly until the API has created the certificate authority", async () => {
		await t.db.insert(organization).values({ id: "org_one", name: "Acme", slug: "acme-corp" });
		const out = capture();
		expect(await run(["enroll-token", "--name", "n", "--runtime", "docker"], out, env)).toBe(1);
		expect(out.errors[0]).toContain("certificate authority");
		expect(await t.db.select().from(enrollToken)).toHaveLength(0);
	});

	it("prints a pinned, single-use join token and stores only its hash with an audit entry", async () => {
		await t.db
			.insert(instanceSetting)
			.values({ organizationId: null, key: "pki.ca_cert", value: caPem });
		const out = capture();
		expect(
			await run(["enroll-token", "--name", "build-1", "--runtime", "kubernetes"], out, env),
			out.errors.join(),
		).toBe(0);
		const token = out.lines[0] ?? "";
		expect(out.lines).toHaveLength(1);
		expect(token.startsWith(JOIN_TOKEN_PREFIX)).toBe(true);
		const payload = JoinTokenPayloadSchema.parse(
			JSON.parse(Buffer.from(token.slice(JOIN_TOKEN_PREFIX.length), "base64url").toString("utf8")),
		);
		expect(payload).toMatchObject({
			gateway: "https://control.example.com:4443",
			enrollUrl: "https://control.example.com:4443/agent/enroll",
			caSha256: certSha256Fingerprint(caPem),
		});

		const [row] = await t.db.select().from(enrollToken);
		expect(row).toMatchObject({
			organizationId: "org_one",
			name: "build-1",
			runtime: "kubernetes",
			usedAt: null,
		});
		expect(row?.tokenHash).toBe(sha256Hex(payload.secret));
		expect(JSON.stringify(row)).not.toContain(payload.secret);
		expect((row?.expiresAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(15 * 60_000);

		const audit = await t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, "node.enroll_token"));
		expect(audit).toHaveLength(1);
		expect(JSON.stringify(audit)).not.toContain(payload.secret);
	});

	it("needs --org once several organizations exist", async () => {
		await t.db.insert(organization).values({ id: "org_two", name: "Globex", slug: "globex" });
		const ambiguous = capture();
		expect(await run(["enroll-token", "--name", "n", "--runtime", "docker"], ambiguous, env)).toBe(
			1,
		);
		expect(ambiguous.errors[0]).toContain("--org");
		const unknown = capture();
		expect(
			await run(
				["enroll-token", "--name", "n", "--runtime", "docker", "--org", "nope"],
				unknown,
				env,
			),
		).toBe(1);
		const picked = capture();
		expect(
			await run(
				["enroll-token", "--name", "n", "--runtime", "docker", "--org", "globex"],
				picked,
				env,
			),
		).toBe(0);
		const rows = await t.db
			.select()
			.from(enrollToken)
			.where(eq(enrollToken.organizationId, "org_two"));
		expect(rows).toHaveLength(1);
	});
});
