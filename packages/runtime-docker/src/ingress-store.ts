import { randomBytes } from "node:crypto";
import {
	access,
	chmod,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { dnsLabel, scopeName } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";

/**
 * Owns `<dataDir>/traefik`. The proxy only ever sees `dynamic/`; files are staged in `tmp/`
 * (same filesystem) and renamed into place so Traefik never reads a half-written file.
 *
 * With a `filePrefix` (external edge mode) every route file name starts with it. The directory is then shared with the
 * control plane's own route file, and this store only ever writes or removes names it builds itself, so that file is
 * never touched.
 */
export class IngressStore {
	private readonly root: string;
	private readonly stagingDir: string;
	readonly dynamicDir: string;

	constructor(
		dataDir: string,
		private readonly filePrefix = "",
	) {
		this.root = join(dataDir, "traefik");
		this.dynamicDir = join(this.root, "dynamic");
		this.stagingDir = join(this.root, "tmp");
	}

	/**
	 * Creates the directories and returns the real path that gets bind-mounted into the proxy. The proxy runs as an
	 * unprivileged user that is neither the owner nor in the group, so `dynamic/` must be world readable whatever
	 * the umask of the agent's service is (`mkdir` applies the umask, hence the explicit chmod). The parents stay
	 * private: a bind mount is resolved by the engine, so the proxy never needs to traverse them.
	 */
	async ensure(): Promise<string> {
		await mkdir(this.dynamicDir, { recursive: true, mode: 0o755 });
		await chmod(this.dynamicDir, 0o755);
		await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
		return realpath(this.dynamicDir);
	}

	fileName(ref: WorkloadRef): string {
		return `${this.filePrefix}${dnsLabel(`${scopeName(ref)}-${ref.name}`, 120)}.yml`;
	}

	async write(ref: WorkloadRef, yaml: string): Promise<void> {
		await this.ensure();
		const staged = join(this.stagingDir, `${this.fileName(ref)}.${randomBytes(6).toString("hex")}`);
		const handle = await open(staged, "w", 0o644);
		try {
			await handle.writeFile(yaml, "utf8");
			await handle.chmod(0o644);
			await handle.sync();
		} finally {
			await handle.close();
		}
		try {
			await rename(staged, join(this.dynamicDir, this.fileName(ref)));
		} catch (err) {
			await rm(staged, { force: true });
			throw err;
		}
	}

	/** Returns whether a file existed, so callers know the proxy has a route to forget. */
	async remove(ref: WorkloadRef): Promise<boolean> {
		const file = join(this.dynamicDir, this.fileName(ref));
		const existed = await access(file).then(
			() => true,
			() => false,
		);
		await rm(file, { force: true });
		return existed;
	}

	private canaryFile(ref: WorkloadRef): string {
		return join(this.root, "canary", this.fileName(ref).replace(/\.yml$/, ".json"));
	}

	/**
	 * Records which revision is the held canary of a workload. Which containers are the canary cannot be read from
	 * the containers alone: a promoted canary keeps its labels. The file lives beside, not inside, `dynamic/`.
	 */
	async writeCanary(ref: WorkloadRef, canaryRevisionId: string): Promise<void> {
		const file = this.canaryFile(ref);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		const staged = join(this.stagingDir, `${basename(file)}.${randomBytes(6).toString("hex")}`);
		await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
		await writeFile(staged, JSON.stringify({ canaryRevisionId }), { mode: 0o600 });
		try {
			await rename(staged, file);
		} catch (err) {
			await rm(staged, { force: true });
			throw err;
		}
	}

	/** The held canary's revision, or null when the workload has none. */
	async readCanary(ref: WorkloadRef): Promise<string | null> {
		try {
			const parsed: unknown = JSON.parse(await readFile(this.canaryFile(ref), "utf8"));
			if (typeof parsed === "object" && parsed !== null && "canaryRevisionId" in parsed) {
				return typeof parsed.canaryRevisionId === "string" ? parsed.canaryRevisionId : null;
			}
			return null;
		} catch (err) {
			if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
				return null;
			}
			throw err;
		}
	}

	async removeCanary(ref: WorkloadRef): Promise<void> {
		await rm(this.canaryFile(ref), { force: true });
	}

	private scaleFile(ref: WorkloadRef): string {
		return join(this.root, "scale", this.fileName(ref).replace(/\.yml$/, ".json"));
	}

	/**
	 * Records how many replicas a workload was scaled to. The replica label says how many a deploy asked for, which
	 * stops being true after `workload.scale`; this marker is what status reports until the next deploy clears it.
	 */
	async writeScale(ref: WorkloadRef, replicas: number): Promise<void> {
		const file = this.scaleFile(ref);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
		const staged = join(this.stagingDir, `${basename(file)}.${randomBytes(6).toString("hex")}`);
		await writeFile(staged, JSON.stringify({ replicas }), { mode: 0o600 });
		try {
			await rename(staged, file);
		} catch (err) {
			await rm(staged, { force: true });
			throw err;
		}
	}

	/** The replica count the workload was scaled to, or null when it runs as deployed. */
	async readScale(ref: WorkloadRef): Promise<number | null> {
		try {
			const parsed: unknown = JSON.parse(await readFile(this.scaleFile(ref), "utf8"));
			if (typeof parsed === "object" && parsed !== null && "replicas" in parsed) {
				const n = parsed.replicas;
				return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
			}
			return null;
		} catch (err) {
			if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
				return null;
			}
			throw err;
		}
	}

	async removeScale(ref: WorkloadRef): Promise<void> {
		await rm(this.scaleFile(ref), { force: true });
	}
}
