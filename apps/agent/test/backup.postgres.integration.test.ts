import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommand, generateSigningKeyPair, signCommand } from "@wcws/crypto";
import { LABELS, labelsFor } from "@wcws/runtime";
import { DockerRuntime } from "@wcws/runtime-docker";
import { AGENT_CAPABILITIES, type AgentResult, OpSchema } from "@wcws/shared";
import { generateIdentity, identityToRecipient } from "age-encryption";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_LIMITS, Dispatcher } from "../src/dispatcher";
import { WorkloadRegistry } from "../src/registry";
import { collect } from "./helpers/fake-runtime";
import { type OpInput, ref, waitUntil } from "./helpers/fixtures";
import { FakeTransport } from "./helpers/harness";

const IMAGE = "postgres:17-alpine";
const BackupResultSchema = z.object({
	objectKey: z.string(),
	sizeBytes: z.number(),
	sha256: z.string(),
});
const docker = new Docker();

async function dockerAvailable(): Promise<boolean> {
	try {
		await docker.ping();
		return true;
	} catch {
		return false;
	}
}

const available = await dockerAvailable();

async function ensureImage(): Promise<void> {
	try {
		await docker.getImage(IMAGE).inspect();
	} catch {
		const stream = await docker.pull(IMAGE);
		await new Promise<void>((resolve, reject) =>
			docker.modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve())),
		);
	}
}

describe.skipIf(!available)(
	"backup and restore against a real postgres:17-alpine container",
	() => {
		const workloadRef = ref("pg-it");
		const user = "app";
		const password = "it-secret/pa$$word with 'quotes'";
		const database = "appdb";
		const containerName = `wcws-agent-it-${randomBytes(4).toString("hex")}`;

		let dataDir: string;
		let runtime: DockerRuntime;
		let dispatcher: Dispatcher;
		const transport = new FakeTransport();
		const signing = generateSigningKeyPair();
		const shutdown = new AbortController();
		let identity: string;
		let recipient: string;

		async function sql(databaseName: string, statement: string): Promise<string> {
			const exec = await runtime.execStream(
				workloadRef,
				[
					"psql",
					"-h",
					"127.0.0.1",
					"-U",
					user,
					"-d",
					databaseName,
					"-v",
					"ON_ERROR_STOP=1",
					"-tA",
					"-c",
					statement,
				],
				{ env: { PGPASSWORD: password } },
			);
			const out = collect(exec.stdout);
			const { exitCode, stderr } = await exec.wait();
			if (exitCode !== 0) throw new Error(`psql failed (${exitCode}): ${stderr}`);
			return (await out).toString().trim();
		}

		async function command(op: OpInput): Promise<AgentResult> {
			const signed = signCommand(buildCommand("nod_it", OpSchema.parse(op)), signing.privateKeyPem);
			dispatcher.handleFrame(JSON.stringify({ type: "command", command: signed }));
			await waitUntil(
				() => transport.results.some((r) => r.commandId === signed.id),
				`result of ${op.kind}`,
				120_000,
				20,
			);
			const result = transport.results.find((r) => r.commandId === signed.id);
			if (!result) throw new Error("unreachable");
			return result;
		}

		beforeAll(async () => {
			await ensureImage();
			dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-it-"));
			identity = await generateIdentity();
			recipient = await identityToRecipient(identity);

			const container = await docker.createContainer({
				name: containerName,
				Image: IMAGE,
				Env: [`POSTGRES_USER=${user}`, `POSTGRES_PASSWORD=${password}`, `POSTGRES_DB=${database}`],
				Labels: {
					...labelsFor(workloadRef, "rev_it_1"),
					[LABELS.replica]: "0",
					"wcws.io/component": "workload",
				},
				HostConfig: { NetworkMode: "bridge" },
			});
			await container.start();

			runtime = new DockerRuntime({ dataDir });
			// The image restarts postgres once while initialising; TCP only answers from the final server.
			const deadline = Date.now() + 90_000;
			for (;;) {
				try {
					if ((await sql(database, "select 1")) === "1") break;
				} catch {
					if (Date.now() > deadline) throw new Error("postgres did not become ready");
					await new Promise((r) => setTimeout(r, 500));
				}
			}

			dispatcher = new Dispatcher({
				agentId: "nod_it",
				signingPublicKeyPem: signing.publicKeyPem,
				runtime,
				transport,
				clock: { now: () => Date.now() },
				capabilities: new Set(AGENT_CAPABILITIES),
				policy: {},
				dataDir,
				loadBuilder: async () => {
					throw new Error("no builder in this test");
				},
				registry: new WorkloadRegistry(null),
				limits: DEFAULT_LIMITS,
				shutdown: shutdown.signal,
			});
		}, 180_000);

		afterAll(async () => {
			shutdown.abort();
			await dispatcher?.drain(500);
			await docker
				.getContainer(containerName)
				.remove({ force: true, v: true })
				.catch(() => undefined);
			if (dataDir) await rm(dataDir, { recursive: true, force: true });
		}, 60_000);

		const dbCreds = (databaseName: string) => ({
			engine: "postgres" as const,
			databaseName,
			username: user,
			password,
		});

		async function fingerprint(databaseName: string): Promise<string> {
			return sql(
				databaseName,
				"select count(*) || ':' || md5(string_agg(id::text || '|' || title || '|' || coalesce(note, '<null>'), ',' order by id)) from items",
			);
		}

		it("backs up, then restores into a fresh database with identical data", async () => {
			await sql(
				database,
				`create table items (id int primary key, title text not null, note text);
			 create index items_title_idx on items (title);
			 insert into items select g, 'item ' || g || ' ' || md5(g::text), case when g % 7 = 0 then null else 'Ünïcode ''quoted'' ' || repeat('x', g % 50) end from generate_series(1, 60000) g;
			 insert into items values (100001, E'line1\\nline2\\ttab', E'back\\\\slash "double"');`,
			);
			const original = await fingerprint(database);
			expect(original.startsWith("60001:")).toBe(true);

			const backup = await command({
				kind: "backup.run",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: dbCreds(database),
				destination: { type: "local", path: "integration" },
				ageRecipient: recipient,
			});
			expect(backup.ok).toBe(true);
			if (!backup.ok) return;
			const data = BackupResultSchema.parse(backup.data);
			expect(data.objectKey).toMatch(
				/^acme-co\/shop\/prod\/pg-it\/\d{8}T\d{6}Z-brn_it_1\.dump\.age$/,
			);

			const stored = join(dataDir, "backups", "integration", data.objectKey);
			const ciphertext = await readFile(stored);
			expect(data.sizeBytes).toBe(ciphertext.length);
			expect(data.sizeBytes).toBeGreaterThan(100_000);
			expect(ciphertext.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
			expect(ciphertext.includes(Buffer.from("PGDMP"))).toBe(false);
			expect((await stat(stored)).mode & 0o777).toBe(0o600);

			await sql("postgres", "create database restored_db");
			const restore = await command({
				kind: "backup.restore",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: dbCreds("restored_db"),
				source: { type: "local", path: "integration" },
				objectKey: data.objectKey,
				ageIdentity: identity,
			});
			expect(restore).toMatchObject({ ok: true });
			expect(await fingerprint("restored_db")).toBe(original);
			expect(
				await sql(
					"restored_db",
					"select indexname from pg_indexes where tablename = 'items' order by 1",
				),
			).toBe("items_pkey\nitems_title_idx");
		}, 180_000);

		it("restoring again over existing data replaces it instead of failing or duplicating", async () => {
			const [object] = await readdir(
				join(dataDir, "backups", "integration", "acme-co", "shop", "prod", "pg-it"),
			);
			const before = await fingerprint("restored_db");
			await sql("restored_db", "insert into items values (999999, 'stray row', null)");
			const result = await command({
				kind: "backup.restore",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: dbCreds("restored_db"),
				source: { type: "local", path: "integration" },
				objectKey: `acme-co/shop/prod/pg-it/${object}`,
				ageIdentity: identity,
			});
			expect(result.ok).toBe(true);
			expect(await fingerprint("restored_db")).toBe(before);
		}, 120_000);

		it("fails cleanly when the target database does not exist", async () => {
			const [object] = await readdir(
				join(dataDir, "backups", "integration", "acme-co", "shop", "prod", "pg-it"),
			);
			const result = await command({
				kind: "backup.restore",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: dbCreds("no_such_db"),
				source: { type: "local", path: "integration" },
				objectKey: `acme-co/shop/prod/pg-it/${object}`,
				ageIdentity: identity,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.code).toBe("RUNTIME_ERROR");
				expect(result.error.message).toMatch(/pg_restore exited with code [1-9]/);
				expect(result.error.message).toContain("no_such_db");
				expect(result.error.message).not.toContain(password);
			}
		}, 60_000);

		it("fails the backup and stores nothing when the database does not exist", async () => {
			const result = await command({
				kind: "backup.run",
				backupRunId: "brn_it_2",
				ref: workloadRef,
				db: dbCreds("no_such_db"),
				destination: { type: "local", path: "integration-failed" },
				ageRecipient: recipient,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.message).toMatch(/pg_dump exited with code [1-9]/);
			const leftovers = await readdir(join(dataDir, "backups", "integration-failed"), {
				recursive: true,
			}).catch(() => []);
			expect(leftovers.filter((f) => f.endsWith(".age") || f.endsWith(".partial"))).toEqual([]);
		}, 60_000);

		// The official image trusts loopback TCP, so a wrong password is not detected there; an unknown role is.
		it("fails the backup for an unknown database role without leaking the password", async () => {
			const result = await command({
				kind: "backup.run",
				backupRunId: "brn_it_3",
				ref: workloadRef,
				db: { ...dbCreds(database), username: "ghost_role" },
				destination: { type: "local", path: "integration-failed" },
				ageRecipient: recipient,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.message).toMatch(/role "ghost_role" does not exist/);
				expect(result.error.message).not.toContain(password);
			}
		}, 60_000);
	},
);
