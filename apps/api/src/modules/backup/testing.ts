import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppError, type Op, type WorkloadStatus } from "@wcws/shared";
import { Decrypter, Encrypter } from "age-encryption";
import type { FakeHub } from "../gateway/testing";

type RunOp = Extract<Op, { kind: "backup.run" }>;
type RestoreOp = Extract<Op, { kind: "backup.restore" }>;
type VolumeRunOp = Extract<Op, { kind: "volume.backup" }>;
type VolumeRestoreOp = Extract<Op, { kind: "volume.restore" }>;

export type FakeAgentState = {
	/** What a dump of each workload contains. */
	dumps: Map<string, Buffer>;
	/** What the last restore delivered to each workload (decrypted). */
	restored: Map<string, Buffer>;
	runs: RunOp[];
	restores: RestoreOp[];
	/** Phase `workload.status` reports; "unreadable" answers with something that is not a status list. */
	phase: WorkloadStatus["phase"] | "unreadable";
	/** The next `backup.run` fails with this error. */
	failNextRun: AppError | null;
	failNextDelete: AppError | null;
	/** While set, `backup.restore` waits for it before touching the object (models a long restore). */
	holdRestore: Promise<void> | null;
	/** While set, `volume.backup` waits for it before archiving (models a long backup). */
	holdRun: Promise<void> | null;
	/** What `backup.run` reports as its object key instead of the real one (models a lying node). */
	reportObjectKey: string | null;
	/** What each volume (`<service id>/<volume>`) contains; a volume restore replaces it. */
	volumes: Map<string, Buffer>;
	volumeRuns: VolumeRunOp[];
	volumeRestores: VolumeRestoreOp[];
};

const stamp = () =>
	new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");

/**
 * A node that really does what the agent does for backups, against a local directory: dumps are
 * encrypted to the age recipient, restores decrypt with the identity, objects live under
 * `<dataDir>/backups/<destination path>/<object key>`. Only local destinations are supported.
 */
export function installFakeAgent(hub: FakeHub, dataDir: string): FakeAgentState {
	const state: FakeAgentState = {
		dumps: new Map(),
		restored: new Map(),
		runs: [],
		restores: [],
		phase: "running",
		failNextRun: null,
		failNextDelete: null,
		holdRestore: null,
		holdRun: null,
		reportObjectKey: null,
		volumes: new Map(),
		volumeRuns: [],
		volumeRestores: [],
	};
	const fileFor = (destination: { type: string; path?: string }, key: string): string => {
		if (destination.type !== "local" || !destination.path) {
			throw new AppError("BAD_REQUEST", "The fake agent only stores to local destinations.");
		}
		return join(dataDir, "backups", destination.path, key);
	};

	hub.handle("volume.backup", async (_node, op) => {
		if (op.kind !== "volume.backup") throw new Error("unexpected op");
		if (state.failNextRun) {
			const failure = state.failNextRun;
			state.failNextRun = null;
			throw failure;
		}
		state.volumeRuns.push(op);
		await state.holdRun;
		const plain =
			state.volumes.get(`${op.ref.workloadId}/${op.volume}`) ?? Buffer.from("empty volume");
		const encrypter = new Encrypter();
		encrypter.addRecipient(op.ageRecipient);
		const cipher = Buffer.from(await encrypter.encrypt(plain));
		const objectKey = [
			op.ref.orgSlug,
			op.ref.projectSlug,
			op.ref.environmentSlug,
			op.ref.name,
			"volumes",
			op.volume,
			`${stamp()}-${op.backupRunId}.tar.age`,
		].join("/");
		const file = fileFor(op.destination, objectKey);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, cipher);
		return {
			objectKey: state.reportObjectKey ?? objectKey,
			sizeBytes: cipher.length,
			sha256: createHash("sha256").update(cipher).digest("hex"),
		};
	});

	hub.handle("volume.restore", async (_node, op) => {
		if (op.kind !== "volume.restore") throw new Error("unexpected op");
		state.volumeRestores.push(op);
		await state.holdRestore;
		const cipher = await readFile(fileFor(op.source, op.objectKey));
		if (
			cipher.length !== op.sizeBytes ||
			createHash("sha256").update(cipher).digest("hex") !== op.sha256
		) {
			throw new AppError(
				"BAD_REQUEST",
				"The backup object does not match the size and digest recorded when it was made, so it was not restored.",
			);
		}
		const decrypter = new Decrypter();
		decrypter.addIdentity(op.ageIdentity);
		state.volumes.set(
			`${op.ref.workloadId}/${op.volume}`,
			Buffer.from(await decrypter.decrypt(cipher)),
		);
		return {};
	});

	hub.handle("backup.run", async (_node, op) => {
		if (op.kind !== "backup.run") throw new Error("unexpected op");
		if (state.failNextRun) {
			const failure = state.failNextRun;
			state.failNextRun = null;
			throw failure;
		}
		state.runs.push(op);
		const plain = state.dumps.get(op.ref.workloadId) ?? Buffer.from("-- empty dump --");
		const encrypter = new Encrypter();
		encrypter.addRecipient(op.ageRecipient);
		const cipher = Buffer.from(await encrypter.encrypt(plain));
		const objectKey = [
			op.ref.orgSlug,
			op.ref.projectSlug,
			op.ref.environmentSlug,
			op.ref.name,
			`${stamp()}-${op.backupRunId}.dump.age`,
		].join("/");
		const file = fileFor(op.destination, objectKey);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, cipher);
		return {
			objectKey: state.reportObjectKey ?? objectKey,
			sizeBytes: cipher.length,
			sha256: createHash("sha256").update(cipher).digest("hex"),
		};
	});

	hub.handle("backup.restore", async (_node, op) => {
		if (op.kind !== "backup.restore") throw new Error("unexpected op");
		state.restores.push(op);
		await state.holdRestore;
		const decrypter = new Decrypter();
		decrypter.addIdentity(op.ageIdentity);
		let plain: Buffer;
		try {
			plain = Buffer.from(
				await decrypter.decrypt(await readFile(fileFor(op.source, op.objectKey))),
			);
		} catch (e) {
			throw new AppError(
				"BAD_REQUEST",
				`The backup could not be decrypted (wrong key or damaged object): ${e instanceof Error ? e.message : "unknown"}`,
			);
		}
		state.restored.set(op.ref.workloadId, plain);
		return {};
	});

	hub.handle("backup.delete", async (_node, op) => {
		if (op.kind !== "backup.delete") throw new Error("unexpected op");
		if (state.failNextDelete) {
			const failure = state.failNextDelete;
			state.failNextDelete = null;
			throw failure;
		}
		if (!op.objectKey.endsWith(".age")) {
			throw new AppError("BAD_REQUEST", "Only encrypted backup objects can be deleted.");
		}
		const file = fileFor(op.destination, op.objectKey);
		const existed = await readFile(file).then(
			() => true,
			() => false,
		);
		await rm(file, { force: true });
		return { removed: existed };
	});

	hub.handle("backup.probe", async (_node, op) => {
		if (op.kind !== "backup.probe") throw new Error("unexpected op");
		const file = fileFor(op.destination, `.wcws-probe-${randomBytes(4).toString("hex")}`);
		const payload = randomBytes(32);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, payload);
		const back = await readFile(file);
		await rm(file, { force: true });
		if (!back.equals(payload)) throw new AppError("RUNTIME_ERROR", "Read back different data.");
		return { latencyMs: 1 };
	});

	hub.handle("workload.status", async (_node, op) => {
		if (op.kind !== "workload.status") throw new Error("unexpected op");
		if (state.phase === "unreadable") return { note: "not a status list" };
		return op.refs.map(
			(ref): WorkloadStatus => ({
				workloadId: ref.workloadId,
				phase: state.phase as WorkloadStatus["phase"],
				readyReplicas: state.phase === "running" ? 1 : 0,
				desiredReplicas: 1,
				updatedAt: new Date().toISOString(),
			}),
		);
	});
	return state;
}
