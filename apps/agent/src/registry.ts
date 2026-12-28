import { readFile } from "node:fs/promises";
import { getLogger } from "@wcws/logger";
import { type WorkloadRef, WorkloadRefSchema } from "@wcws/shared";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "./config";
import { errorMessage } from "./util";

const log = getLogger("agent.registry");

const MAX_REFS = 1000;
const FileSchema = z.object({
	version: z.literal(1),
	workloads: z.array(WorkloadRefSchema).max(MAX_REFS),
});

/**
 * The workloads this agent has been asked to run. Heartbeats report status for exactly these.
 * Holds references only (ids and slugs), never specs or secrets.
 */
export class WorkloadRegistry {
	private readonly refs = new Map<string, WorkloadRef>();
	private writes: Promise<void> = Promise.resolve();

	constructor(private readonly file: string | null) {}

	async load(): Promise<void> {
		if (!this.file) return;
		let raw: string;
		try {
			raw = await readFile(this.file, "utf8");
		} catch (e) {
			if (isNotFound(e)) return;
			throw e;
		}
		try {
			const parsed = FileSchema.parse(JSON.parse(raw));
			for (const ref of parsed.workloads) this.refs.set(ref.workloadId, ref);
		} catch (e) {
			log.warn({ err: errorMessage(e) }, "ignoring unreadable workload registry");
		}
	}

	list(): WorkloadRef[] {
		return [...this.refs.values()];
	}

	add(ref: WorkloadRef): void {
		const known = this.refs.get(ref.workloadId);
		if (known && JSON.stringify(known) === JSON.stringify(ref)) return;
		if (!known && this.refs.size >= MAX_REFS) {
			log.warn(
				{ workloadId: ref.workloadId },
				"workload registry is full; not tracking this workload",
			);
			return;
		}
		this.refs.set(ref.workloadId, ref);
		this.persist();
	}

	remove(workloadId: string): void {
		if (this.refs.delete(workloadId)) this.persist();
	}

	/** Resolves once every write queued so far has reached disk. */
	flush(): Promise<void> {
		return this.writes;
	}

	private persist(): void {
		const file = this.file;
		if (!file) return;
		const body = `${JSON.stringify({ version: 1, workloads: this.list() })}\n`;
		this.writes = this.writes
			.then(() => writeFileAtomic(file, body, 0o600))
			.catch((e: unknown) =>
				log.warn({ err: errorMessage(e) }, "could not persist workload registry"),
			);
	}
}
