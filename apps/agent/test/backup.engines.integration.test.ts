import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommand, generateSigningKeyPair, signCommand } from "@wcws/crypto";
import { LABELS, labelsFor } from "@wcws/runtime";
import { DockerRuntime } from "@wcws/runtime-docker";
import { AGENT_CAPABILITIES, type AgentResult, OpSchema, type WorkloadRef } from "@wcws/shared";
import { generateIdentity, identityToRecipient } from "age-encryption";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_LIMITS, Dispatcher } from "../src/dispatcher";
import { WorkloadRegistry } from "../src/registry";
import { collect } from "./helpers/fake-runtime";
import { type OpInput, ref, waitUntil } from "./helpers/fixtures";
import { FakeTransport } from "./helpers/harness";

const docker = new Docker();
const ResultSchema = z.object({ objectKey: z.string(), sizeBytes: z.number(), sha256: z.string() });

async function imageIsLocal(image: string): Promise<boolean> {
	try {
		await docker.getImage(image).inspect();
		return true;
	} catch {
		return false;
	}
}

type EngineCase = {
	engine: "mysql" | "mariadb" | "mongo";
	image: string;
	env: string[];
	/** Runs a statement in the database as the app user, returning trimmed stdout. */
	query: (c: Container, database: string, statement: string) => Promise<string>;
	seed: (c: Container) => Promise<void>;
	fingerprint: (c: Container, database: string) => Promise<string>;
	/** Create the empty database the restore should fill, or drop the source for engines that restore in place. */
	prepareRestoreTarget: (c: Container) => Promise<string>;
	extension: string;
};

type Container = { ref: WorkloadRef; runtime: DockerRuntime };

const USER = "app";
// Spaces, slashes, dollars and double quotes exercise argv/env/YAML transport. A single quote is left out
// on purpose: the official mysql image's entrypoint builds SQL from MYSQL_PASSWORD and breaks on it.
const PASSWORD = 'it-secret/pa$$word with spaces & "double"';
const ROOT_PASSWORD = "it-root-secret";

async function run(
	c: Container,
	argv: string[],
	env: Record<string, string> = {},
): Promise<string> {
	const exec = await c.runtime.execStream(c.ref, argv, { env });
	const out = collect(exec.stdout);
	const { exitCode, stderr } = await exec.wait();
	if (exitCode !== 0) throw new Error(`${argv[0]} failed (${exitCode}): ${stderr}`);
	return (await out).toString().trim();
}

function sqlCase(
	engine: "mysql" | "mariadb",
	image: string,
	prefix: "MYSQL" | "MARIADB",
	client: string,
): EngineCase {
	const connect = (user: string): string[] => [
		client,
		"--protocol=tcp",
		"-h",
		"127.0.0.1",
		"-u",
		user,
		"-N",
		"-B",
	];
	const asUser = (c: Container, database: string, statement: string) =>
		run(c, [...connect(USER), database, "-e", statement], { MYSQL_PWD: PASSWORD });
	return {
		engine,
		image,
		extension: "sql",
		env: [
			`${prefix}_ROOT_PASSWORD=${ROOT_PASSWORD}`,
			`${prefix}_DATABASE=appdb`,
			`${prefix}_USER=${USER}`,
			`${prefix}_PASSWORD=${PASSWORD}`,
		],
		query: asUser,
		seed: async (c) => {
			await asUser(
				c,
				"appdb",
				`create table items (id int primary key, title varchar(200) not null, note text);
				 insert into items select n_, concat('item ', n_, ' ', md5(n_)), if(n_ % 7 = 0, null, concat('Ünïcode ''quoted'' ', repeat('x', n_ % 50))) from (
				   select a.n + b.n * 10 + c.n * 100 + d.n * 1000 + 1 as n_ from
				   (select 0 n union select 1 union select 2 union select 3 union select 4 union select 5 union select 6 union select 7 union select 8 union select 9) a,
				   (select 0 n union select 1 union select 2 union select 3 union select 4 union select 5 union select 6 union select 7 union select 8 union select 9) b,
				   (select 0 n union select 1 union select 2 union select 3 union select 4 union select 5 union select 6 union select 7 union select 8 union select 9) c,
				   (select 0 n union select 1 union select 2 union select 3 union select 4 union select 5 union select 6 union select 7 union select 8 union select 9) d
				 ) nums;
				 insert into items values (100001, 'line1\\nline2\\ttab', 'back\\\\slash "double"');
				 create view big_items as select id from items where id > 5000;`,
			);
		},
		fingerprint: (c, database) =>
			asUser(
				c,
				database,
				"set session group_concat_max_len = 1073741824; select concat(count(*), ':', md5(group_concat(concat(id, '|', title, '|', ifnull(note, '<null>')) order by id separator ','))) from items",
			),
		prepareRestoreTarget: async (c) => {
			await run(
				c,
				[
					...connect("root"),
					"-e",
					`create database restored_db; grant all on restored_db.* to '${USER}'@'%'`,
				],
				{
					MYSQL_PWD: ROOT_PASSWORD,
				},
			);
			return "restored_db";
		},
	};
}

const mongoEval =
	(user: string, password: string) => (c: Container, database: string, script: string) =>
		run(c, [
			"mongosh",
			"--quiet",
			"--host",
			"127.0.0.1",
			"-u",
			user,
			"-p",
			password,
			"--authenticationDatabase",
			"admin",
			database,
			"--eval",
			script,
		]);

const mongoCase: EngineCase = {
	engine: "mongo",
	image: "mongo:8.0.38",
	extension: "archive.gz",
	env: [`MONGO_INITDB_ROOT_USERNAME=${USER}`, `MONGO_INITDB_ROOT_PASSWORD=${PASSWORD}`],
	query: (c, database, statement) => mongoEval(USER, PASSWORD)(c, database, statement),
	seed: async (c) => {
		await mongoEval(USER, PASSWORD)(
			c,
			"appdb",
			`const docs = [];
			 for (let i = 1; i <= 20000; i++) docs.push({ _id: i, title: 'item ' + i, note: i % 7 === 0 ? null : 'Ünïcode "quoted" ' + 'x'.repeat(i % 50), nested: { a: [i, i * 2], b: { c: 'deep' } } });
			 db.items.insertMany(docs);
			 db.items.createIndex({ title: 1 });
			 db.items.insertOne({ _id: 100001, title: 'line1\\nline2\\ttab', note: 'back\\\\slash' });`,
		);
	},
	fingerprint: (c, database) =>
		mongoEval(USER, PASSWORD)(
			c,
			database,
			"print(db.items.countDocuments() + ':' + db.runCommand({ dbHash: 1 }).collections.items + ':' + db.items.getIndexes().map(i => i.name).sort().join(','))",
		),
	// mongorestore writes into the database it dumped from, so the "fresh" target is the source after dropping it.
	prepareRestoreTarget: async (c) => {
		await mongoEval(USER, PASSWORD)(c, "appdb", "db.dropDatabase()");
		return "appdb";
	},
};

const CASES: EngineCase[] = [
	sqlCase("mysql", "mysql:8.4.13", "MYSQL", "mysql"),
	sqlCase("mariadb", "mariadb:11.8.9", "MARIADB", "mariadb"),
	mongoCase,
];

const availability = new Map<string, boolean>();
for (const c of CASES) {
	let up = false;
	try {
		await docker.ping();
		up = await imageIsLocal(c.image);
	} catch {
		up = false;
	}
	availability.set(c.engine, up);
}

describe.each(CASES)("backup and restore against a real $image container", (c) => {
	const workloadRef = ref(`${c.engine}-it`);
	const containerName = `wcws-agent-it-${c.engine}-${randomBytes(4).toString("hex")}`;
	const transport = new FakeTransport();
	const signing = generateSigningKeyPair();
	const shutdown = new AbortController();
	let dataDir: string;
	let runtime: DockerRuntime;
	let dispatcher: Dispatcher;
	let container: Container;
	let identity: string;
	let recipient: string;

	async function command(op: OpInput): Promise<AgentResult> {
		const signed = signCommand(buildCommand("nod_it", OpSchema.parse(op)), signing.privateKeyPem);
		dispatcher.handleFrame(JSON.stringify({ type: "command", command: signed }));
		await waitUntil(
			() => transport.results.some((r) => r.commandId === signed.id),
			`result of ${op.kind}`,
			150_000,
			20,
		);
		const result = transport.results.find((r) => r.commandId === signed.id);
		if (!result) throw new Error("unreachable");
		return result;
	}

	const skip = !availability.get(c.engine);

	beforeAll(async () => {
		if (skip) return;
		dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-it-"));
		identity = await generateIdentity();
		recipient = await identityToRecipient(identity);
		const created = await docker.createContainer({
			name: containerName,
			Image: c.image,
			Env: c.env,
			Labels: {
				...labelsFor(workloadRef, "rev_it_1"),
				[LABELS.replica]: "0",
				"wcws.io/component": "workload",
			},
			HostConfig: { NetworkMode: "bridge" },
		});
		await created.start();
		runtime = new DockerRuntime({ dataDir });
		container = { ref: workloadRef, runtime };

		const deadline = Date.now() + 420_000;
		for (;;) {
			try {
				await c.query(
					container,
					"appdb",
					c.engine === "mongo" ? "db.runCommand({ ping: 1 }).ok" : "select 1",
				);
				break;
			} catch {
				if (Date.now() > deadline) throw new Error(`${c.image} did not become ready`);
				await new Promise((r) => setTimeout(r, 1000));
			}
		}
		await c.seed(container);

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
	}, 480_000);

	afterAll(async () => {
		shutdown.abort();
		await dispatcher?.drain(500);
		await docker
			.getContainer(containerName)
			.remove({ force: true, v: true })
			.catch(() => undefined);
		if (dataDir) await rm(dataDir, { recursive: true, force: true });
	}, 60_000);

	const creds = (databaseName: string) => ({
		engine: c.engine,
		databaseName,
		username: USER,
		password: PASSWORD,
	});

	it.skipIf(skip)(
		"backs up with credentials off the command line and restores identical data",
		async () => {
			const original = await c.fingerprint(container, "appdb");
			expect(original).toMatch(/^\d+:/);

			const backup = await command({
				kind: "backup.run",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: creds("appdb"),
				destination: { type: "local", path: "integration" },
				ageRecipient: recipient,
			});
			if (!backup.ok) throw new Error(`backup failed: ${backup.error.message}`);
			const data = ResultSchema.parse(backup.data);
			expect(data.objectKey.endsWith(`.${c.extension}.age`)).toBe(true);
			const ciphertext = await readFile(join(dataDir, "backups", "integration", data.objectKey));
			expect(ciphertext.length).toBe(data.sizeBytes);
			expect(ciphertext.subarray(0, 21).toString()).toBe("age-encryption.org/v1");

			const target = await c.prepareRestoreTarget(container);
			const restore = await command({
				kind: "backup.restore",
				backupRunId: "brn_it_1",
				ref: workloadRef,
				db: creds(target),
				source: { type: "local", path: "integration" },
				objectKey: data.objectKey,
				ageIdentity: identity,
			});
			if (!restore.ok) throw new Error(`restore failed: ${restore.error.message}`);
			expect(await c.fingerprint(container, target)).toBe(original);
		},
		240_000,
	);

	it.skipIf(skip)(
		"reports a failing dump and stores nothing",
		async () => {
			const result = await command({
				kind: "backup.run",
				backupRunId: "brn_it_2",
				ref: workloadRef,
				db: { ...creds("appdb"), username: "ghost_user" },
				destination: { type: "local", path: "integration-failed" },
				ageRecipient: recipient,
			});
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.message).not.toContain(PASSWORD);
			const stored = await readdir(join(dataDir, "backups", "integration-failed"), {
				recursive: true,
			}).catch(() => []);
			expect(stored.filter((f) => f.endsWith(".age") || f.endsWith(".partial"))).toEqual([]);
		},
		120_000,
	);
});
