import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import { getLogger, scrubString } from "@wcws/logger";
import { LABELS, type LocalImageInfo } from "@wcws/runtime";
import { AppError, normalizeImageReference, type WorkloadRef } from "@wcws/shared";
import type Docker from "dockerode";
import { z } from "zod";
import {
	COMPONENTS,
	DOCKER_LABELS,
	HELPER_IMAGE,
	HELPER_USER,
	MIB,
	STOP_TIMEOUT_SEC,
} from "./constants";
import { FrameDemuxer } from "./demux";
import { assertNoReservedLabels } from "./labels";
import { pickFreeSubnet } from "./subnet";

const log = getLogger("runtime-docker");

export function statusCodeOf(err: unknown): number | undefined {
	if (typeof err === "object" && err !== null && "statusCode" in err) {
		const code = (err as { statusCode: unknown }).statusCode;
		return typeof code === "number" ? code : undefined;
	}
	return undefined;
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Runs `fn`, swallowing engine errors whose HTTP status is in `codes` (already stopped, already gone). */
export async function ignoreStatus<T>(
	codes: number[],
	fn: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await fn();
	} catch (err) {
		const code = statusCodeOf(err);
		if (code !== undefined && codes.includes(code)) return undefined;
		throw err;
	}
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function abortError(): Error {
	const err = new Error("Deployment was cancelled.");
	err.name = "AbortError";
	return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError();
}

export type PullAuth = { server: string; username: string; password: string };

export type JobSpec = {
	cmd: string[];
	/** Network name; omitted jobs run without any network. */
	network?: string;
	user?: string;
	capAdd?: string[];
	mounts?: Docker.MountSettings[];
	/** Memory budget in MiB. The page cache of a large copy is charged to it, so bulk jobs need more than the default. */
	memoryMiB?: number;
	timeoutMs: number;
	signal?: AbortSignal;
};

export type JobResult = { exitCode: number; output: string; timedOut: boolean };

function workloadSelector(ref: WorkloadRef): string[] {
	return [
		`${LABELS.workloadId}=${ref.workloadId}`,
		`${LABELS.org}=${ref.orgSlug}`,
		`${LABELS.project}=${ref.projectSlug}`,
		`${LABELS.environment}=${ref.environmentSlug}`,
		`${LABELS.name}=${ref.name}`,
	];
}

/** Thin, typed layer over dockerode for the operations the runtime composes. */
export class Engine {
	constructor(
		readonly docker: Docker,
		private readonly fallbackSubnetPool: string,
	) {}

	/* ---------------------------------------------------------------- networks and volumes */

	async ensureNetwork(name: string, labels: Record<string, string>): Promise<void> {
		const existing = await ignoreStatus([404], () => this.docker.getNetwork(name).inspect());
		if (existing) return;
		try {
			await this.createNetwork(name, labels);
		} catch (err) {
			// Concurrent creators: someone else won the race, which is the outcome we wanted.
			if (statusCodeOf(err) === 409) return;
			throw err;
		}
	}

	private async createNetwork(name: string, labels: Record<string, string>): Promise<void> {
		const base = { Name: name, Driver: "bridge", CheckDuplicate: true, Labels: labels };
		try {
			await this.docker.createNetwork(base);
			return;
		} catch (err) {
			if (!/predefined address pools/i.test(errorMessage(err))) throw err;
			log.warn(
				{ network: name },
				"docker address pools are exhausted, allocating from the fallback pool",
			);
		}
		// Docker Desktop hands out a fixed number of subnets. When they are used up we pick a free
		// block ourselves instead of failing every deployment.
		for (let attempt = 0; attempt < 5; attempt++) {
			const used = await this.usedSubnets();
			const subnet = pickFreeSubnet(this.fallbackSubnetPool, 24, used);
			if (!subnet) {
				throw new AppError(
					"RUNTIME_ERROR",
					`Docker has no free address pool left and ${this.fallbackSubnetPool} is full.`,
				);
			}
			try {
				await this.docker.createNetwork({
					...base,
					IPAM: { Driver: "default", Config: [{ Subnet: subnet }] },
				});
				return;
			} catch (err) {
				if (statusCodeOf(err) === 409) return;
				if (!/overlap|pool/i.test(errorMessage(err))) throw err;
			}
		}
		throw new AppError("RUNTIME_ERROR", `Could not allocate a subnet for network ${name}.`);
	}

	private async usedSubnets(): Promise<string[]> {
		const networks = await this.docker.listNetworks();
		return networks.flatMap((n) =>
			(n.IPAM?.Config ?? []).map((c: { Subnet?: string }) => c.Subnet ?? ""),
		);
	}

	/** Returns true when the volume did not exist before. */
	async ensureVolume(name: string, labels: Record<string, string>): Promise<boolean> {
		const existing = await ignoreStatus([404], () => this.docker.getVolume(name).inspect());
		if (existing) return false;
		await this.docker.createVolume({ Name: name, Driver: "local", Labels: labels });
		return true;
	}

	async removeNetworkIfEmpty(name: string): Promise<void> {
		const network = await ignoreStatus([404], () => this.docker.getNetwork(name).inspect());
		if (!network || Object.keys(network.Containers ?? {}).length > 0) return;
		if (network.Labels?.[LABELS.managed] !== "true") return;
		await ignoreStatus([404, 403], () => this.docker.getNetwork(name).remove());
	}

	/* ---------------------------------------------------------------- images */

	async imageExists(image: string): Promise<boolean> {
		const found = await ignoreStatus([404], () =>
			this.docker.getImage(normalizeImageReference(image)).inspect(),
		);
		return found !== undefined;
	}

	/**
	 * Registry digests and source label of a local image, by name or id. Undefined when the engine has no such image.
	 * RepoDigests entries look like `repo@sha256:...`; only the digest part is kept.
	 */
	async imageInfo(nameOrId: string): Promise<LocalImageInfo | undefined> {
		const info = await ignoreStatus([404], () => this.docker.getImage(nameOrId).inspect());
		if (!info) return undefined;
		const digests = new Set<string>();
		for (const entry of info.RepoDigests ?? []) {
			const digest = entry.slice(entry.indexOf("@") + 1);
			if (/^sha256:[a-f0-9]{64}$/.test(digest)) digests.add(digest);
		}
		return {
			id: info.Id,
			digests: [...digests],
			sourceLabel: info.Config?.Labels?.["org.opencontainers.image.source"] ?? null,
		};
	}

	/** Refuses an image that carries labels the runtime reserves for itself; see `assertNoReservedLabels`. */
	async assertImageLabels(image: string): Promise<void> {
		const info = await ignoreStatus([404], () =>
			this.docker.getImage(normalizeImageReference(image)).inspect(),
		);
		assertNoReservedLabels(image, info?.Config?.Labels);
	}

	/**
	 * Pulls `image`, reporting coarse progress. Credentials only travel in the registry auth
	 * header and are never part of any message produced here.
	 */
	async pullImage(
		image: string,
		opts: { auth?: PullAuth; onProgress?: (message: string) => void; signal?: AbortSignal } = {},
	): Promise<void> {
		throwIfAborted(opts.signal);
		const authconfig = opts.auth
			? {
					username: opts.auth.username,
					password: opts.auth.password,
					serveraddress: opts.auth.server,
				}
			: undefined;
		const layers = new Map<string, { current: number; total: number }>();
		let lastEmit = 0;
		const onAbort = () => (stream as unknown as { destroy?: () => void } | undefined)?.destroy?.();
		let stream: NodeJS.ReadableStream | undefined;
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			stream = await this.docker.createImage(authconfig ? { authconfig } : {}, {
				// Never a name without a tag: the Engine API would pull every tag of the repository for it.
				fromImage: normalizeImageReference(image),
			});
			const pulling = stream;
			await new Promise<void>((resolve, reject) => {
				this.docker.modem.followProgress(
					pulling,
					(err: Error | null) => (err ? reject(err) : resolve()),
					(event: {
						id?: string;
						status?: string;
						progressDetail?: { current?: number; total?: number };
					}) => {
						if (event.id && event.progressDetail?.total) {
							layers.set(event.id, {
								current: event.progressDetail.current ?? 0,
								total: event.progressDetail.total,
							});
						}
						const now = Date.now();
						if (opts.onProgress && layers.size > 0 && now - lastEmit > 2000) {
							lastEmit = now;
							let current = 0;
							let total = 0;
							for (const l of layers.values()) {
								current += l.current;
								total += l.total;
							}
							opts.onProgress(
								`Pulling ${shortImage(image)}: ${(current / MIB).toFixed(1)} of ${(total / MIB).toFixed(1)} MiB`,
							);
						}
					},
				);
			});
		} catch (err) {
			throwIfAborted(opts.signal);
			throw new AppError(
				"RUNTIME_ERROR",
				`Pulling ${shortImage(image)} failed: ${scrubString(errorMessage(err))}`,
			);
		} finally {
			opts.signal?.removeEventListener("abort", onAbort);
		}
	}

	async ensureImage(image: string): Promise<void> {
		if (!(await this.imageExists(image))) await this.pullImage(image);
	}

	/* ---------------------------------------------------------------- containers */

	async listWorkloadContainers(ref: WorkloadRef): Promise<Docker.ContainerInfo[]> {
		return this.docker.listContainers({ all: true, filters: { label: workloadSelector(ref) } });
	}

	async listAllWorkloadContainers(): Promise<Docker.ContainerInfo[]> {
		return this.docker.listContainers({
			all: true,
			filters: {
				label: [`${LABELS.managed}=true`, `${DOCKER_LABELS.component}=${COMPONENTS.workload}`],
			},
		});
	}

	async stopContainer(id: string): Promise<void> {
		await ignoreStatus([304, 404], () =>
			this.docker.getContainer(id).stop({ t: STOP_TIMEOUT_SEC }),
		);
	}

	async startContainer(id: string): Promise<void> {
		await ignoreStatus([304], () => this.docker.getContainer(id).start());
	}

	async removeContainer(id: string): Promise<void> {
		await ignoreStatus([404, 409], () =>
			this.docker.getContainer(id).remove({ force: true, v: true }),
		);
	}

	/** Last `lines` lines of output, for failure messages. Never throws. */
	async tailLogs(id: string, lines: number): Promise<string> {
		try {
			const raw = await this.docker
				.getContainer(id)
				.logs({ stdout: true, stderr: true, tail: lines, follow: false });
			const demux = new FrameDemuxer();
			return demux
				.push(raw)
				.map((f) => f.data.toString("utf8"))
				.join("")
				.trim();
		} catch {
			return "";
		}
	}

	/**
	 * Runs a command in a short-lived, locked-down helper container (read-only, no caps unless
	 * asked, tiny memory budget) and returns its exit code and output. No shell is involved.
	 */
	async runJob(spec: JobSpec): Promise<JobResult> {
		await this.ensureImage(HELPER_IMAGE);
		const container = await this.docker.createContainer(helperOptions(spec));
		let timedOut = false;
		try {
			await container.start();
			const onAbort = () => void container.kill().catch(() => undefined);
			spec.signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				timedOut = true;
				void container.kill().catch(() => undefined);
			}, spec.timeoutMs);
			try {
				const result = (await container.wait()) as { StatusCode: number };
				throwIfAborted(spec.signal);
				const output = await this.tailLogs(container.id, 20);
				return { exitCode: timedOut ? 124 : result.StatusCode, output, timedOut };
			} finally {
				clearTimeout(timer);
				spec.signal?.removeEventListener("abort", onAbort);
			}
		} finally {
			await this.removeContainer(container.id);
		}
	}

	/**
	 * Writes an archive into a named volume. The archive goes onto a created, never started helper container
	 * that mounts the volume, so the content never exists in a running process and ownership and modes come
	 * from the archive headers. The helper is removed again whatever happens. A stream is written as it arrives;
	 * the caller watches it for errors, because the engine may accept a stream that broke off.
	 */
	async putArchive(volume: string, archive: Buffer | Readable): Promise<void> {
		await this.ensureImage(HELPER_IMAGE);
		const container = await this.docker.createContainer(
			helperOptions({
				cmd: ["true"],
				mounts: [{ Type: "volume", Source: volume, Target: "/mnt", ReadOnly: false }],
				timeoutMs: 0,
			}),
		);
		try {
			await container.putArchive(archive, { path: "/mnt" });
		} finally {
			await this.removeContainer(container.id);
		}
	}

	/**
	 * Size of each given file (absolute path, volume mounted at `/mnt`) that exists in the volume; files that do
	 * not exist are absent from the map. Answered by the engine from a created, never started helper, so no
	 * process runs with the volume and nothing in it is read.
	 */
	async statVolumeFiles(volume: string, paths: string[]): Promise<Map<string, number>> {
		await this.ensureImage(HELPER_IMAGE);
		const container = await this.docker.createContainer(
			helperOptions({
				cmd: ["true"],
				mounts: [{ Type: "volume", Source: volume, Target: "/mnt", ReadOnly: true }],
				timeoutMs: 0,
			}),
		);
		try {
			const sizes = new Map<string, number>();
			for (const path of paths) {
				const res: unknown = await ignoreStatus([404], () => container.infoArchive({ path }));
				const size = pathStatSize(res);
				if (size !== undefined) sizes.set(path, size);
			}
			return sizes;
		} finally {
			await this.removeContainer(container.id);
		}
	}

	/** True while any container, running or not, mounts the volume. */
	async volumeInUse(name: string): Promise<boolean> {
		const users = await this.docker.listContainers({ all: true, filters: { volume: [name] } });
		return users.length > 0;
	}

	async volumeExists(name: string): Promise<boolean> {
		return (await ignoreStatus([404], () => this.docker.getVolume(name).inspect())) !== undefined;
	}

	private async listVolumeNames(labels: string[]): Promise<string[]> {
		const { Volumes } = await this.docker.listVolumes({ filters: { label: labels } });
		return (Volumes ?? []).map((v) => v.Name);
	}

	/** Config volumes of a workload. They may hold secrets, so they are tracked by their own label. */
	async listConfigVolumes(ref: WorkloadRef): Promise<string[]> {
		return this.listVolumeNames([
			`${LABELS.managed}=true`,
			`${LABELS.workloadId}=${ref.workloadId}`,
			DOCKER_LABELS.configMount,
		]);
	}

	async removeVolume(name: string): Promise<void> {
		await ignoreStatus([404], () => this.docker.getVolume(name).remove());
	}

	/** Removes helper containers a crashed process may have left behind. */
	async sweepJobs(): Promise<void> {
		const leftovers = await this.docker.listContainers({
			all: true,
			filters: { label: [`${DOCKER_LABELS.component}=${COMPONENTS.job}`] },
		});
		await Promise.all(leftovers.map((c) => this.removeContainer(c.Id)));
	}
}

/** Locked-down helper container: read-only rootfs, no caps unless asked, tiny memory budget. */
export function helperOptions(spec: JobSpec): Docker.ContainerCreateOptions {
	return {
		name: `wcws-job-${randomBytes(5).toString("hex")}`,
		Image: HELPER_IMAGE,
		Cmd: spec.cmd,
		User: spec.user ?? HELPER_USER,
		Labels: { [LABELS.managed]: "true", [DOCKER_LABELS.component]: COMPONENTS.job },
		NetworkDisabled: spec.network === undefined,
		HostConfig: {
			NetworkMode: spec.network ?? "none",
			Privileged: false,
			CapDrop: ["ALL"],
			...(spec.capAdd ? { CapAdd: spec.capAdd } : {}),
			SecurityOpt: ["no-new-privileges:true"],
			ReadonlyRootfs: true,
			Memory: (spec.memoryMiB ?? 32) * MIB,
			MemorySwap: (spec.memoryMiB ?? 32) * MIB,
			PidsLimit: 32,
			NanoCpus: 500_000_000,
			...(spec.mounts ? { Mounts: spec.mounts } : {}),
		},
	};
}

const PathStat = z.object({ size: z.number() });

/** `HEAD /containers/{id}/archive` answers with the file's stat, as base64 JSON, in a response header. */
function pathStatSize(res: unknown): number | undefined {
	if (typeof res !== "object" || res === null) return undefined;
	if ("resume" in res && typeof res.resume === "function") res.resume();
	const headers = "headers" in res && typeof res.headers === "object" ? res.headers : null;
	const header =
		headers !== null && "x-docker-container-path-stat" in headers
			? headers["x-docker-container-path-stat"]
			: undefined;
	if (typeof header !== "string") return undefined;
	try {
		const parsed = PathStat.safeParse(JSON.parse(Buffer.from(header, "base64").toString("utf8")));
		return parsed.success ? parsed.data.size : undefined;
	} catch {
		return undefined;
	}
}

/** Image reference without any digest, for messages. */
function shortImage(image: string): string {
	return image.split("@")[0] ?? image;
}
