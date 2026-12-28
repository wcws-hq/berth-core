import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCertificateAuthority, sha256Hex } from "@wcws/crypto";
import {
	auditLog,
	enrollToken,
	environment,
	instanceSetting,
	node,
	organization,
	project,
	service,
} from "@wcws/db";
import { createTestDb, postgresAvailable, type TestDb } from "@wcws/db/testing";
import {
	JOIN_TOKEN_PREFIX,
	JoinTokenPayloadSchema,
	LOCAL_NODE_SETTING_KEY,
	type ServiceSpec,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/cli";
import type { Io } from "../src/io";

const available = await postgresAvailable();

function capture(stdoutIsTty = false): Io & { lines: string[]; errors: string[] } {
	const lines: string[] = [];
	const errors: string[] = [];
	return { lines, errors, stdoutIsTty, out: (l) => lines.push(l), err: (l) => errors.push(l) };
}

const env = {
	WCWS_DATA_DIR: "/tmp/wcws-cli-local-node",
	DATABASE_URL: "postgres://u:p@127.0.0.1:1/x",
	WCWS_GATEWAY_URL: "https://control.example.com:4443",
};

describe("wcws enroll-local without a database", () => {
	it("needs a node name", async () => {
		const out = capture();
		expect(await run(["enroll-local"], out, env)).toBe(1);
		expect(out.errors[0]).toContain("--name");
		expect(out.lines).toEqual([]);
	});

	it("never prints a join token to a terminal", async () => {
		const out = capture(true);
		expect(await run(["enroll-local", "--name", "vm1"], out, env)).toBe(1);
		expect(out.errors[0]).toContain("terminal");
		expect(out.lines).toEqual([]);
	});

	it("is listed in the usage text with its two companions", async () => {
		const out = capture();
		expect(await run(["--help"], out, env)).toBe(0);
		const usage = out.lines.join("\n");
		for (const command of ["enroll-local", "local-node-status", "remove-local-node"]) {
			expect(usage).toContain(command);
		}
	});
});

describe.skipIf(!available)("wcws enroll-local, local-node-status and remove-local-node", () => {
	let t: TestDb;
	let dataDir: string;
	let dbEnv: Record<string, string>;

	beforeAll(async () => {
		t = await createTestDb();
		dataDir = mkdtempSync(join(tmpdir(), "wcws-cli-local-"));
		dbEnv = {
			WCWS_DATA_DIR: dataDir,
			DATABASE_URL: t.url,
			WCWS_GATEWAY_URL: "https://control.example.com:4443",
		};
		const ca = await createCertificateAuthority({ commonName: "Test CA" });
		await t.db.insert(organization).values({ id: "org_one", name: "Acme", slug: "acme" });
		await t.db
			.insert(instanceSetting)
			.values({ organizationId: null, key: "pki.ca_cert", value: ca.certPem });
	});
	afterAll(async () => {
		await t.drop();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("prints one pinned token on stdout, keeps the secret out of the database and the audit log, and marks the token as the local one", async () => {
		const out = capture();
		expect(await run(["enroll-local", "--name", "vm1"], out, dbEnv), out.errors.join()).toBe(0);
		expect(out.lines).toHaveLength(1);
		const token = out.lines[0] ?? "";
		expect(token.startsWith(JOIN_TOKEN_PREFIX)).toBe(true);
		const payload = JoinTokenPayloadSchema.parse(
			JSON.parse(Buffer.from(token.slice(JOIN_TOKEN_PREFIX.length), "base64url").toString()),
		);
		expect(out.errors.join("\n")).not.toContain(payload.secret);

		const [row] = await t.db.select().from(enrollToken).where(eq(enrollToken.name, "vm1"));
		expect(row?.tokenHash).toBe(sha256Hex(payload.secret));
		expect(row?.runtime).toBe("docker");
		expect(row?.usedAt).toBeNull();

		const [marker] = await t.db
			.select()
			.from(instanceSetting)
			.where(eq(instanceSetting.key, LOCAL_NODE_SETTING_KEY));
		expect(marker?.value).toEqual({ tokenId: row?.id });

		const audits = await t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.resourceId, row?.id ?? ""));
		expect(audits).toHaveLength(1);
		expect(audits[0]?.action).toBe("node.enroll_token");
		expect(audits[0]?.metadata).toMatchObject({ via: "cli", local: true });
		expect(JSON.stringify(audits[0])).not.toContain(payload.secret);
	});

	it("can be run again before the node enrolls: each run gives its own single-use token", async () => {
		const out = capture();
		expect(await run(["enroll-local", "--name", "vm1"], out, dbEnv)).toBe(0);
		expect(await t.db.select().from(enrollToken).where(eq(enrollToken.name, "vm1"))).toHaveLength(
			2,
		);
	});

	it("reports missing and pending before and after the node row exists", async () => {
		const missing = capture();
		expect(await run(["local-node-status", "--name", "vm2"], missing, dbEnv)).toBe(0);
		expect(missing.lines).toEqual(["missing 0"]);

		await t.db.insert(node).values({ id: "nod_vm2", organizationId: "org_one", name: "vm2" });
		const pending = capture();
		expect(await run(["local-node-status", "--name", "vm2"], pending, dbEnv)).toBe(0);
		expect(pending.lines).toEqual(["pending 0"]);
	});

	it("creates nothing and prints nothing when the node is already enrolled", async () => {
		const tokens = (await t.db.select().from(enrollToken)).length;
		const audits = (await t.db.select().from(auditLog)).length;
		const out = capture();
		expect(await run(["enroll-local", "--name", "vm2"], out, dbEnv)).toBe(10);
		expect(out.lines).toEqual([]);
		expect(out.errors.join("\n")).toContain("already enrolled");
		expect((await t.db.select().from(enrollToken)).length).toBe(tokens);
		expect((await t.db.select().from(auditLog)).length).toBe(audits);
	});

	it("enrolls again once the old node was revoked", async () => {
		await t.db
			.update(node)
			.set({ revokedAt: new Date(), status: "revoked" })
			.where(eq(node.id, "nod_vm2"));
		const out = capture();
		expect(await run(["enroll-local", "--name", "vm2"], out, dbEnv)).toBe(0);
		expect(out.lines).toHaveLength(1);
	});

	it("tells offline, online and ready apart, and counts the services", async () => {
		await t.db
			.insert(node)
			.values({ id: "nod_vm3", organizationId: "org_one", name: "vm3", status: "offline" });
		const status = async () => {
			const out = capture();
			expect(await run(["local-node-status", "--name", "vm3"], out, dbEnv)).toBe(0);
			return out.lines[0];
		};
		expect(await status()).toBe("offline 0");
		await t.db.update(node).set({ status: "online" }).where(eq(node.id, "nod_vm3"));
		expect(await status()).toBe("online 0");
		await t.db
			.update(node)
			.set({ info: { prepare: { ok: true, at: "now", httpPort: 80, httpsPort: 443 } } })
			.where(eq(node.id, "nod_vm3"));
		expect(await status()).toBe("ready 0");
	});

	it("deletes an empty node and its marker, and refuses to remove one that still runs services unless told", async () => {
		await t.db.insert(node).values({ id: "nod_vm4", organizationId: "org_one", name: "vm4" });
		const removed = capture();
		expect(await run(["remove-local-node", "--name", "vm4"], removed, dbEnv)).toBe(0);
		expect(removed.lines).toEqual(["deleted"]);
		expect(await t.db.select().from(node).where(eq(node.id, "nod_vm4"))).toHaveLength(0);

		await t.db
			.insert(project)
			.values({ id: "prj_1", organizationId: "org_one", name: "P", slug: "p" });
		await t.db.insert(environment).values({
			id: "env_1",
			organizationId: "org_one",
			projectId: "prj_1",
			name: "E",
			slug: "e",
		});
		await t.db.insert(service).values({
			id: "svc_1",
			organizationId: "org_one",
			environmentId: "env_1",
			name: "web",
			spec: {} as ServiceSpec,
			nodeId: "nod_vm3",
		});
		const status = capture();
		await run(["local-node-status", "--name", "vm3"], status, dbEnv);
		expect(status.lines).toEqual(["ready 1"]);

		const refused = capture();
		expect(await run(["remove-local-node", "--name", "vm3"], refused, dbEnv)).toBe(1);
		expect(refused.errors[0]).toContain("1 service(s) still run");
		expect(await t.db.select().from(node).where(eq(node.id, "nod_vm3"))).toHaveLength(1);

		const forced = capture();
		expect(await run(["remove-local-node", "--name", "vm3", "--yes"], forced, dbEnv)).toBe(0);
		expect(forced.lines).toEqual(["revoked"]);
		const [revoked] = await t.db.select().from(node).where(eq(node.id, "nod_vm3"));
		expect(revoked?.status).toBe("revoked");
		expect(revoked?.revokedAt).not.toBeNull();
	});
});

describe.skipIf(!available)(
	"wcws enroll-local before first-run setup and with several organizations",
	() => {
		let t: TestDb;
		let dbEnv: Record<string, string>;

		beforeAll(async () => {
			t = await createTestDb();
			dbEnv = { ...env, WCWS_DATA_DIR: "/tmp/wcws-cli-local-setup", DATABASE_URL: t.url };
		});
		afterAll(async () => {
			await t.drop();
		});

		it("says setup is pending and creates nothing while no organization exists", async () => {
			const out = capture();
			expect(await run(["enroll-local", "--name", "vm1"], out, dbEnv)).toBe(11);
			expect(out.lines).toEqual([]);
			expect(out.errors.join("\n")).toContain("First-run setup is not finished");
			expect(await t.db.select().from(enrollToken)).toHaveLength(0);
			const status = capture();
			expect(await run(["local-node-status", "--name", "vm1"], status, dbEnv)).toBe(0);
			expect(status.lines).toEqual(["setup 0"]);
		});

		it("enrolls into the operator organization when several exist, without being told which", async () => {
			const ca = await createCertificateAuthority({ commonName: "Test CA" });
			await t.db
				.insert(instanceSetting)
				.values({ organizationId: null, key: "pki.ca_cert", value: ca.certPem });
			await t.db
				.insert(organization)
				.values({ id: "org_op", name: "Operator", slug: "operator", isOperator: true });
			await t.db.insert(organization).values({ id: "org_two", name: "Tenant", slug: "tenant" });
			const out = capture();
			expect(await run(["enroll-local", "--name", "vm1"], out, dbEnv), out.errors.join()).toBe(0);
			const [row] = await t.db.select().from(enrollToken).where(eq(enrollToken.name, "vm1"));
			expect(row?.organizationId).toBe("org_op");
		});
	},
);
