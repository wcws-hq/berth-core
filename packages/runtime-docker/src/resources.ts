import { readFile, stat, statfs } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isManagedImageLabels, isManagedLabels, LABELS } from "@wcws/runtime";
import {
	AppError,
	type ContainerSummary,
	type DiskUsage,
	type ImageSummary,
	MAX_PRUNE_ITEMS,
	MAX_RESOURCE_ITEMS,
	type NodeResources,
	type PruneResult,
	type PruneTargets,
	type RemovedItem,
	type VolumeSummary,
} from "@wcws/shared";
import type Docker from "dockerode";
import { z } from "zod";
import { COMPONENTS, DOCKER_LABELS, MIB } from "./constants";
import { errorMessage, ignoreStatus } from "./engine";

/** Resources younger than this are never pruned: a freshly built image may not be deployed yet. */
export const IMAGE_GRACE_SEC = 60 * 60;
const VOLUME_GRACE_SEC = 60 * 60;
const CONTAINER_GRACE_SEC = 5 * 60;
const STOPPED_STATES = new Set(["exited", "created", "dead"]);
const INSPECT_LIMIT = 300;
const INSPECT_CONCURRENCY = 8;
const LABEL_SUMMARY_MAX = 16;

type Labels = Record<string, string>;

type EngineContainer = {
	id: string;
	name: string;
	image: string;
	imageId: string;
	state: string;
	status: string;
	labels: Labels;
	createdSec: number;
	volumeNames: string[];
};

type EngineImage = {
	id: string;
	tags: string[];
	sizeBytes: number;
	/** Bytes this image shares with other images; null or missing when the engine does not report it. */
	sharedBytes?: number | null;
	labels: Labels;
	createdSec: number;
};

type EngineVolume = {
	name: string;
	labels: Labels;
	sizeBytes: number | null;
	refCount: number | null;
	createdSec: number | null;
};

export type EngineSnapshot = {
	containers: EngineContainer[];
	images: EngineImage[];
	volumes: EngineVolume[];
	networks: Array<{
		id: string;
		name: string;
		driver: string;
		scope: string;
		labels: Labels;
		containers: number;
	}>;
	disk: DiskUsage;
	buildCache: { records: number; reclaimableBytes: number };
	/**
	 * True only on Docker's classic image stores, where `SharedSize` is the bytes of layers other images hold too.
	 * Elsewhere (the containerd image store above all) it does not describe what removing an image frees, so no
	 * image is credited with bytes that are certainly freed.
	 */
	sharedSizeTrusted?: boolean;
};

/* --------------------------------------------------------------- parsing the engine's answers */

const nullableList = <T extends z.ZodType>(item: T) =>
	z
		.array(item)
		.nullish()
		.transform((v) => v ?? []);
const count = z.number().catch(0);

/** `GET /system/df`: older and newer engines differ in what they report, and empty lists come back as null. */
const DfSchema = z.object({
	LayersSize: count,
	Images: nullableList(z.object({ Containers: count, Size: count })),
	Containers: nullableList(z.object({ SizeRw: count, State: z.string().catch("") })),
	Volumes: nullableList(
		z.object({
			Name: z.string(),
			UsageData: z.object({ Size: z.number(), RefCount: z.number() }).nullish(),
		}),
	),
	BuildCache: nullableList(z.object({ Size: count, InUse: z.boolean().catch(false) })),
});

const BuilderPruneSchema = z.object({
	CachesDeleted: z
		.array(z.string())
		.nullish()
		.transform((v) => v ?? []),
	SpaceReclaimed: count,
});

export type DfView = {
	layersBytes: number;
	images: { containers: number; sizeBytes: number }[];
	containers: { sizeRw: number; running: boolean }[];
	volumes: { name: string; sizeBytes: number | null; refCount: number | null }[];
	buildCache: { sizeBytes: number; inUse: boolean }[];
};

export function parseDf(raw: unknown): DfView {
	const parsed = DfSchema.safeParse(raw);
	const df = parsed.success ? parsed.data : DfSchema.parse({});
	return {
		layersBytes: df.LayersSize,
		images: df.Images.map((i) => ({ containers: i.Containers, sizeBytes: i.Size })),
		containers: df.Containers.map((c) => ({
			sizeRw: Math.max(0, c.SizeRw),
			running: c.State === "running",
		})),
		// A size of -1 means the engine did not measure the volume.
		volumes: df.Volumes.map((v) => ({
			name: v.Name,
			sizeBytes: v.UsageData && v.UsageData.Size >= 0 ? v.UsageData.Size : null,
			refCount: v.UsageData && v.UsageData.RefCount >= 0 ? v.UsageData.RefCount : null,
		})),
		buildCache: df.BuildCache.map((b) => ({ sizeBytes: b.Size, inUse: b.InUse })),
	};
}

/** Every image kind a cleanup can remove: what the usage card counts as reclaimable. */
const ALL_IMAGE_TARGETS: PruneTargets = {
	untaggedImages: true,
	danglingImages: true,
	unusedImages: true,
	buildCache: false,
	stoppedContainers: false,
	unusedVolumes: false,
};

function diskUsageOf(df: DfView, snap: Omit<EngineSnapshot, "disk">, nowSec: number): DiskUsage {
	const imageBytes =
		df.layersBytes > 0 ? df.layersBytes : df.images.reduce((n, i) => n + i.sizeBytes, 0);
	// What a cleanup would really remove, from the container list. The engine's own per-image container count
	// is zero for every image on the containerd image store, which made all of them look reclaimable.
	const removable = imageCandidates(snap, ALL_IMAGE_TARGETS, nowSec);
	const imageMax = Math.min(imageBytes, sum(removable));
	const imageMin = Math.min(
		imageMax,
		removable.reduce((n, i) => n + i.uniqueBytes, 0),
	);
	const containerBytes = df.containers.reduce((n, c) => n + c.sizeRw, 0);
	const containerReclaimable = df.containers
		.filter((c) => !c.running)
		.reduce((n, c) => n + c.sizeRw, 0);
	const volumeBytes = df.volumes.reduce((n, v) => n + (v.sizeBytes ?? 0), 0);
	const volumeReclaimable = df.volumes
		.filter((v) => v.refCount === 0)
		.reduce((n, v) => n + (v.sizeBytes ?? 0), 0);
	const cacheBytes = df.buildCache.reduce((n, b) => n + b.sizeBytes, 0);
	const cacheReclaimable = df.buildCache
		.filter((b) => !b.inUse)
		.reduce((n, b) => n + b.sizeBytes, 0);
	return {
		images: {
			count: snap.images.length,
			sizeBytes: imageBytes,
			reclaimableBytes: imageMin,
			reclaimableMaxBytes: imageMax,
		},
		containers: {
			count: df.containers.length,
			sizeBytes: containerBytes,
			reclaimableBytes: containerReclaimable,
			reclaimableMaxBytes: containerReclaimable,
		},
		volumes: {
			count: df.volumes.length,
			sizeBytes: volumeBytes,
			reclaimableBytes: volumeReclaimable,
			reclaimableMaxBytes: volumeReclaimable,
		},
		buildCache: {
			count: df.buildCache.length,
			sizeBytes: cacheBytes,
			reclaimableBytes: cacheReclaimable,
			reclaimableMaxBytes: cacheReclaimable,
		},
		totalBytes: imageBytes + containerBytes + volumeBytes + cacheBytes,
	};
}

/* ------------------------------------------------------------------------- snapshot */

async function mapLimited<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (let i = next++; i < items.length; i = next++) {
			out[i] = await fn(items[i] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

type EngineInfo = { Driver?: string; DockerRootDir?: string; DriverStatus?: unknown };

const CLASSIC_STORAGE_DRIVERS: Record<string, true> = {
	overlay2: true,
	overlay: true,
	btrfs: true,
	zfs: true,
	devicemapper: true,
	vfs: true,
	"fuse-overlayfs": true,
	aufs: true,
};

/** Only a known classic storage driver, with no containerd snapshotter behind it, makes `SharedSize` meaningful. */
function trustsSharedSize(info: EngineInfo): boolean {
	const containerdStore =
		Array.isArray(info.DriverStatus) &&
		info.DriverStatus.some(
			(row) =>
				Array.isArray(row) &&
				row[0] === "driver-type" &&
				String(row[1]).startsWith("io.containerd"),
		);
	return !containerdStore && CLASSIC_STORAGE_DRIVERS[info.Driver ?? ""] === true;
}

export async function takeSnapshot(
	docker: Docker,
	nowSec: number = Math.floor(Date.now() / 1000),
): Promise<EngineSnapshot> {
	// `all` lists untagged images too (a default listing hides most of them on the containerd image store);
	// `shared-size` makes the engine report how much of each image other images share. Older engines ignore it.
	const imageQuery = { all: true, "shared-size": true };
	const [containerList, imageList, volumeList, networkList, dfRaw, sharedSizeTrusted] =
		await Promise.all([
			docker.listContainers({ all: true }),
			docker.listImages(imageQuery),
			docker.listVolumes(),
			docker.listNetworks(),
			docker.df() as Promise<unknown>,
			// An engine that cannot describe itself is not trusted to describe layer sharing either.
			docker.info().then(
				(info) => trustsSharedSize(info as EngineInfo),
				() => false,
			),
		]);
	const df = parseDf(dfRaw);
	const dfVolumes = new Map(df.volumes.map((v) => [v.name, v]));
	// With `all`, the classic image store also lists the intermediate layers of every build. They are untagged
	// parents of other images and cannot be removed on their own, so they are not images a person can see.
	const parentIds = new Set(imageList.flatMap((i) => (i.ParentId ? [i.ParentId] : [])));
	const base: Omit<EngineSnapshot, "disk"> = {
		sharedSizeTrusted,
		containers: containerList.map((c) => ({
			id: c.Id,
			name: (c.Names[0] ?? c.Id).replace(/^\//, ""),
			image: c.Image,
			imageId: c.ImageID,
			state: c.State,
			status: c.Status,
			labels: c.Labels ?? {},
			createdSec: c.Created,
			volumeNames: (c.Mounts ?? []).flatMap((m) => (m.Type === "volume" && m.Name ? [m.Name] : [])),
		})),
		images: imageList
			.map((i) => ({
				id: i.Id,
				// The containerd image store names untagged leftovers `moby-dangling@sha256:...`: a placeholder, not a tag.
				tags: (i.RepoTags ?? []).filter(
					(t) => t !== "<none>:<none>" && !t.startsWith("moby-dangling@"),
				),
				sizeBytes: Math.max(0, i.Size),
				sharedBytes: typeof i.SharedSize === "number" && i.SharedSize >= 0 ? i.SharedSize : null,
				labels: i.Labels ?? {},
				createdSec: i.Created,
			}))
			.filter((i) => i.tags.length > 0 || !parentIds.has(i.id)),
		volumes: (volumeList.Volumes ?? []).map((v) => {
			const usage = dfVolumes.get(v.Name);
			// `CreatedAt` is in the engine's answer but not in the type definitions.
			const stamp = "CreatedAt" in v && typeof v.CreatedAt === "string" ? v.CreatedAt : undefined;
			const created = stamp ? Date.parse(stamp) : Number.NaN;
			return {
				name: v.Name,
				labels: v.Labels ?? {},
				sizeBytes: usage?.sizeBytes ?? null,
				refCount: usage?.refCount ?? null,
				createdSec: Number.isNaN(created) ? null : Math.floor(created / 1000),
			};
		}),
		networks: networkList.map((n) => ({
			id: n.Id,
			name: n.Name,
			driver: n.Driver,
			scope: n.Scope,
			labels: n.Labels ?? {},
			containers: Object.keys(n.Containers ?? {}).length,
		})),
		buildCache: {
			records: df.buildCache.filter((b) => !b.inUse).length,
			reclaimableBytes: df.buildCache.filter((b) => !b.inUse).reduce((n, b) => n + b.sizeBytes, 0),
		},
	};
	return { ...base, disk: diskUsageOf(df, base, nowSec) };
}

/* -------------------------------------------------------------------------- resources */

function wcwsLabels(labels: Labels): Labels {
	return Object.fromEntries(
		Object.entries(labels)
			.filter(([k]) => k.startsWith("wcws.io/"))
			.slice(0, LABEL_SUMMARY_MAX),
	);
}

const iso = (sec: number | null): string | null =>
	sec === null || sec <= 0 ? null : new Date(sec * 1000).toISOString();

/** Containers' CPU and memory limits, from `inspect`. Best effort: a container that vanished has none. */
export async function containerLimits(
	docker: Docker,
	ids: string[],
): Promise<Map<string, { cpuMillis: number | null; memoryMiB: number | null }>> {
	const out = new Map<string, { cpuMillis: number | null; memoryMiB: number | null }>();
	await mapLimited(ids.slice(0, INSPECT_LIMIT), INSPECT_CONCURRENCY, async (id) => {
		const info = await ignoreStatus([404], () => docker.getContainer(id).inspect());
		if (!info) return;
		const host = info.HostConfig;
		const nano = host.NanoCpus ?? 0;
		const quota = host.CpuQuota ?? 0;
		const period = host.CpuPeriod ?? 0;
		const cpuMillis =
			nano > 0 ? nano / 1e6 : quota > 0 && period > 0 ? (quota / period) * 1000 : null;
		const memory = host.Memory ?? 0;
		out.set(id, { cpuMillis, memoryMiB: memory > 0 ? memory / MIB : null });
	});
	return out;
}

export function toNodeResources(
	snap: EngineSnapshot,
	limits: Map<string, { cpuMillis: number | null; memoryMiB: number | null }>,
): NodeResources {
	const used = usedImageRefs(snap.containers);
	const usedVolumes = new Set(snap.containers.flatMap((c) => c.volumeNames));
	const cap = <T>(items: T[]): T[] => items.slice(0, MAX_RESOURCE_ITEMS);
	const containers: ContainerSummary[] = snap.containers.map((c) => {
		const managed = isManagedLabels(c.labels);
		const limit = limits.get(c.id);
		const workloadId = c.labels[LABELS.workloadId];
		return {
			id: c.id.slice(0, 12),
			name: c.name,
			image: c.image,
			state: c.state,
			status: c.status,
			managed,
			workload:
				managed && workloadId
					? {
							workloadId,
							org: c.labels[LABELS.org] ?? "",
							project: c.labels[LABELS.project] ?? "",
							environment: c.labels[LABELS.environment] ?? "",
							name: c.labels[LABELS.name] ?? "",
						}
					: null,
			labelCount: Object.keys(c.labels).length,
			labels: wcwsLabels(c.labels),
			cpuMillis: limit?.cpuMillis ?? null,
			memoryMiB: limit?.memoryMiB ?? null,
			createdAt: iso(c.createdSec),
		};
	});
	const images: ImageSummary[] = snap.images.map((i) => ({
		id: i.id.replace(/^sha256:/, "").slice(0, 12),
		tags: i.tags.slice(0, 32),
		sizeBytes: i.sizeBytes,
		inUse: imageInUse(i, used),
		managed: isManagedImageLabels(i.labels),
		dangling: i.tags.length === 0,
		createdAt: iso(i.createdSec),
	}));
	const volumes: VolumeSummary[] = snap.volumes.map((v) => ({
		name: v.name,
		sizeBytes: v.sizeBytes,
		inUse: usedVolumes.has(v.name) || (v.refCount ?? 0) > 0,
		managed: isManagedLabels(v.labels),
		workloadId: v.labels[LABELS.workloadId] ?? null,
		createdAt: iso(v.createdSec),
	}));
	return {
		runtime: "docker",
		truncated: [containers, images, volumes, snap.networks].some(
			(l) => l.length > MAX_RESOURCE_ITEMS,
		),
		containers: cap(containers),
		images: cap(images),
		volumes: cap(volumes),
		networks: cap(
			snap.networks.map((n) => ({
				id: n.id.slice(0, 12),
				name: n.name,
				driver: n.driver,
				scope: n.scope,
				managed: isManagedLabels(n.labels),
				containers: n.containers,
			})),
		),
		disk: snap.disk,
		kubernetes: null,
	};
}

/* ------------------------------------------------------------------------------ prune */

export type PrunePlan = {
	images: Array<RemovedItem & { tags: string[]; uniqueBytes: number }>;
	containers: RemovedItem[];
	volumes: RemovedItem[];
	buildCache: { records: number; reclaimableBytes: number } | null;
};

type UsedImageRefs = { ids: Set<string>; names: Set<string> };

/** A bare image name means its `latest` tag. */
const withTag = (ref: string): string =>
	ref.includes("@") || /:[^/]+$/.test(ref) ? ref : `${ref}:latest`;

/**
 * What the containers (running or stopped) were created from, by image id and by name. The engine's own
 * per-image container count cannot be trusted on every image store, so the container list decides.
 */
function usedImageRefs(containers: EngineSnapshot["containers"]): UsedImageRefs {
	const ids = new Set<string>();
	const names = new Set<string>();
	for (const c of containers) {
		ids.add(c.imageId);
		if (c.image.startsWith("sha256:")) ids.add(c.image);
		else names.add(withTag(c.image));
	}
	return { ids, names };
}

function imageInUse(image: EngineImage, used: UsedImageRefs): boolean {
	return used.ids.has(image.id) || image.tags.some((t) => used.names.has(withTag(t)));
}

/**
 * The images `targets` would remove: unused by any container, at least `IMAGE_GRACE_SEC` old, and either named
 * and built by Berth (`unusedImages`), or nameless and built by Berth (`danglingImages`), or nameless whatever
 * built it (`untaggedImages`: a build leftover carries no label, so nothing else identifies it).
 */
function imageCandidates(
	snap: Omit<EngineSnapshot, "disk">,
	targets: PruneTargets,
	nowSec: number,
): PrunePlan["images"] {
	const used = usedImageRefs(snap.containers);
	return snap.images
		.filter((i) => !imageInUse(i, used))
		.filter((i) => nowSec - i.createdSec >= IMAGE_GRACE_SEC)
		.filter((i) => {
			const managed = isManagedImageLabels(i.labels);
			if (i.tags.length === 0) return targets.untaggedImages || (managed && targets.danglingImages);
			return managed && targets.unusedImages;
		})
		.map((i) => ({
			id: i.id,
			name: i.tags[0] ?? i.id.replace(/^sha256:/, "").slice(0, 12),
			sizeBytes: i.sizeBytes,
			tags: i.tags,
			// What only this image holds: freed for certain, when the engine's sharing figure can be trusted.
			// Otherwise nothing is certain and only the upper bound is stated.
			uniqueBytes:
				snap.sharedSizeTrusted && i.sharedBytes != null
					? Math.max(0, i.sizeBytes - i.sharedBytes)
					: 0,
		}));
}

/**
 * What a prune of `targets` would remove, decided only from the snapshot. The rules are the safety
 * contract: nothing a container uses, nothing younger than its grace period, no infrastructure (edge proxy, edge
 * volumes), a stopped workload keeps the containers of its newest revision, and everything except untagged
 * images needs the managed label.
 */
export function planPrune(snap: EngineSnapshot, targets: PruneTargets, nowSec: number): PrunePlan {
	const usedVolumes = new Set(snap.containers.flatMap((c) => c.volumeNames));

	const images = imageCandidates(snap, targets, nowSec);

	const newestRevision = new Map<string, { created: number; revision: string }>();
	for (const c of snap.containers) {
		const workloadId = c.labels[LABELS.workloadId];
		if (!isManagedLabels(c.labels) || !workloadId) continue;
		const seen = newestRevision.get(workloadId);
		if (!seen || c.createdSec > seen.created) {
			newestRevision.set(workloadId, {
				created: c.createdSec,
				revision: c.labels[LABELS.revision] ?? "",
			});
		}
	}
	const containers = targets.stoppedContainers
		? snap.containers
				.filter((c) => isManagedLabels(c.labels))
				.filter((c) => STOPPED_STATES.has(c.state))
				.filter((c) => nowSec - c.createdSec >= CONTAINER_GRACE_SEC)
				.filter((c) => {
					const component = c.labels[DOCKER_LABELS.component];
					if (component === COMPONENTS.job) return true;
					if (component !== COMPONENTS.workload) return false;
					const workloadId = c.labels[LABELS.workloadId];
					const newest = workloadId ? newestRevision.get(workloadId) : undefined;
					// A stopped service keeps its newest revision so it can be started again.
					return newest !== undefined && (c.labels[LABELS.revision] ?? "") !== newest.revision;
				})
				.map((c) => ({ id: c.id, name: c.name, sizeBytes: null }))
		: [];

	const volumes = targets.unusedVolumes
		? snap.volumes
				.filter((v) => isManagedLabels(v.labels))
				.filter((v) => !usedVolumes.has(v.name) && (v.refCount ?? 0) === 0)
				.filter((v) => {
					const component = v.labels[DOCKER_LABELS.component];
					if (component === COMPONENTS.restoreScratch) return true;
					// Workload data and config volumes only; the proxy's certificate volumes are infrastructure.
					return component === undefined && v.labels[LABELS.workloadId] !== undefined;
				})
				// A volume whose age the engine did not report may be seconds old: it keeps its grace period.
				.filter((v) => v.createdSec !== null && nowSec - v.createdSec >= VOLUME_GRACE_SEC)
				.map((v) => ({ id: v.name, name: v.name, sizeBytes: v.sizeBytes }))
		: [];

	return {
		images,
		containers,
		volumes,
		buildCache: targets.buildCache ? snap.buildCache : null,
	};
}

const sum = (items: RemovedItem[]): number => items.reduce((n, i) => n + (i.sizeBytes ?? 0), 0);
const cut = (items: RemovedItem[]): RemovedItem[] => items.slice(0, MAX_PRUNE_ITEMS);

type Failure = PruneResult["failed"][number];

/**
 * What a plan frees, as a range. Images share layers, so the sum of their sizes is the most it can free and the
 * bytes only each image holds are the least; the exact figure is somewhere between and cannot be known from the
 * engine's list.
 */
function estimateOf(plan: PrunePlan): { low: number; high: number } {
	const rest = sum(plan.volumes) + (plan.buildCache?.reclaimableBytes ?? 0);
	return {
		low: plan.images.reduce((n, i) => n + i.uniqueBytes, 0) + rest,
		high: sum(plan.images) + rest,
	};
}

/** Result of a dry run: the plan, nothing removed. */
export function planToResult(
	plan: PrunePlan,
	dryRun: boolean,
	failed: Failure[] = [],
): PruneResult {
	const images = plan.images.map(({ tags: _tags, uniqueBytes: _unique, ...item }) => item);
	const { low, high } = estimateOf(plan);
	return {
		dryRun,
		reclaimedBytes: low,
		reclaimedMaxBytes: high,
		measured: false,
		images: cut(images),
		containers: cut(plan.containers),
		volumes: cut(plan.volumes),
		buildCache: plan.buildCache
			? { records: plan.buildCache.records, reclaimedBytes: plan.buildCache.reclaimableBytes }
			: null,
		failed: failed.slice(0, MAX_PRUNE_ITEMS),
		truncated: [images, plan.containers, plan.volumes].some((l) => l.length > MAX_PRUNE_ITEMS),
	};
}

/** Free space of the disks that hold the engine's data, or why it could not be read. */
export type DiskReading = { freeBytes: number } | { unreadable: string };

/** Reads the disk before and after a real run. */
export type DiskMeter = {
	read(): Promise<DiskReading>;
	wait(ms: number): Promise<void>;
};

const CONTAINERD_ROOT = "/var/lib/containerd";
/** After removals the engine (containerd above all) releases snapshots in the background: read until it settles. */
const SETTLE_STEP_MS = 1000;
const SETTLE_MAX_MS = 10_000;

/** The directories an engine keeps images in: its own root, and containerd's, which is skipped when absent. */
export async function dockerDataRoots(docker: Docker): Promise<string[]> {
	const info = (await docker.info()) as EngineInfo;
	return [...(info.DockerRootDir ? [info.DockerRootDir] : []), CONTAINERD_ROOT];
}

type Mount = { point: string; device: string };

/** Mount points and devices from `/proc/self/mountinfo`; paths escape spaces and tabs as octal. */
export function parseMountInfo(text: string): Mount[] {
	return text.split("\n").flatMap((line) => {
		const fields = line.split(" ");
		const device = fields[2];
		const point = fields[4];
		if (!device || !point) return [];
		return [
			{
				device,
				point: point.replace(/\\([0-7]{3})/g, (_, octal: string) =>
					String.fromCharCode(Number.parseInt(octal, 8)),
				),
			},
		];
	});
}

/** The mount that holds `path`: the deepest mount point above it, and the later one when two share a point. */
export function mountOf(path: string, mounts: readonly Mount[]): Mount | undefined {
	let best: Mount | undefined;
	for (const m of mounts) {
		const holds = m.point === "/" || path === m.point || path.startsWith(`${m.point}/`);
		if (holds && (best === undefined || m.point.length >= best.point.length)) best = m;
	}
	return best;
}

const isMissing = (err: unknown): boolean =>
	err instanceof Error && "code" in err && err.code === "ENOENT";

/**
 * Measures free space with statfs, once per distinct disk. The data directories cannot be opened by the
 * unprivileged agent user (Docker's root is mode 0710 and owned by root), so each is placed on its mount through
 * the mount table and the mount point is what statfs reads. That needs no access to the data directory itself.
 */
export function diskMeter(
	roots: readonly string[],
	mountTable: () => Promise<string> = () => readFile("/proc/self/mountinfo", "utf8"),
): DiskMeter {
	return {
		async read() {
			// Without a mount table (not Linux) the directory itself is read.
			const mounts = await mountTable().then(parseMountInfo, () => []);
			const seen = new Set<string>();
			const problems: string[] = [];
			let total = 0;
			for (const root of roots) {
				try {
					await stat(root);
				} catch (err) {
					// Absent: this engine does not use it. Anything else (permission denied) says nothing about the mount.
					if (isMissing(err)) continue;
				}
				const mount = mountOf(root, mounts);
				const target = mount?.point ?? root;
				const key = mount?.device ?? target;
				if (seen.has(key)) continue;
				try {
					const fs = await statfs(target);
					seen.add(key);
					total += fs.bfree * fs.bsize;
				} catch (err) {
					problems.push(`${root}: ${errorMessage(err)}`);
				}
			}
			if (seen.size > 0) return { freeBytes: total };
			return {
				unreadable:
					problems.length > 0
						? `The free space of the disk that holds Docker's data could not be read (${problems.join("; ")}).`
						: "Docker's data directory is not on this machine, so the freed space was not measured.",
			};
		},
		wait: (ms) => sleep(ms),
	};
}

/**
 * The reading after a run, once the engine has stopped releasing space: read again every second for at most ten,
 * and stop early after two unchanged readings that are above the starting point (a reading that never moved means
 * the release has not begun, so the full time is given).
 */
async function settledReading(meter: DiskMeter, before: number): Promise<DiskReading> {
	let last = await meter.read();
	let steady = 0;
	for (
		let waited = 0;
		waited < SETTLE_MAX_MS && "freeBytes" in last && steady < 2;
		waited += SETTLE_STEP_MS
	) {
		await meter.wait(SETTLE_STEP_MS);
		const next = await meter.read();
		if ("unreadable" in next) return next;
		steady = next.freeBytes === last.freeBytes && next.freeBytes > before ? steady + 1 : 0;
		last = next;
	}
	return last;
}

/**
 * Remove what `plan` lists, one object at a time without force, so anything that became in use meanwhile is kept.
 * With a `meter`, the freed bytes are the difference of the disk's free space before and after, which is the only
 * honest figure when images share layers. When the disk cannot be read the result says why (`measuredNote`) and
 * carries the lower bound instead.
 */
export async function executePrune(
	docker: Docker,
	plan: PrunePlan,
	signal: AbortSignal,
	meter?: DiskMeter,
): Promise<PruneResult> {
	const before = meter ? await meter.read() : null;
	const failed: Failure[] = [];
	const removed: PrunePlan = { images: [], containers: [], volumes: [], buildCache: null };
	const attempt = async (
		kind: Failure["kind"],
		name: string,
		fn: () => Promise<unknown>,
	): Promise<boolean> => {
		signal.throwIfAborted();
		try {
			await fn();
			return true;
		} catch (err) {
			failed.push({ kind, name: name.slice(0, 500), reason: errorMessage(err).slice(0, 300) });
			return false;
		}
	};

	for (const container of plan.containers) {
		if (
			await attempt("container", container.name, () =>
				docker.getContainer(container.id).remove({ force: false, v: false }),
			)
		) {
			removed.containers.push(container);
		}
	}
	for (const image of plan.images) {
		// Tagged images are untagged one name at a time; the last tag removes the image itself.
		const refs = image.tags.length > 0 ? image.tags : [image.id];
		let ok = true;
		for (const ref of refs) {
			ok = (await attempt("image", ref, () => docker.getImage(ref).remove({ force: false }))) && ok;
		}
		if (ok) removed.images.push(image);
	}
	for (const volume of plan.volumes) {
		if (
			await attempt("volume", volume.name, () =>
				docker.getVolume(volume.name).remove({ force: false }),
			)
		) {
			removed.volumes.push(volume);
		}
	}
	if (plan.buildCache) {
		signal.throwIfAborted();
		try {
			const out = BuilderPruneSchema.parse(await docker.pruneBuilder());
			removed.buildCache = {
				records: out.CachesDeleted.length,
				reclaimableBytes: out.SpaceReclaimed,
			};
		} catch (err) {
			failed.push({
				kind: "buildCache",
				name: "build cache",
				reason: errorMessage(err).slice(0, 300),
			});
		}
	}
	const result = planToResult(removed, false, failed);
	const removedAny =
		removed.images.length + removed.containers.length + removed.volumes.length > 0 ||
		removed.buildCache !== null;
	if (!meter || !before || !removedAny) return result;
	if ("unreadable" in before) return { ...result, measuredNote: before.unreadable.slice(0, 300) };
	const after = await settledReading(meter, before.freeBytes);
	if ("unreadable" in after) return { ...result, measuredNote: after.unreadable.slice(0, 300) };
	return {
		...result,
		reclaimedBytes: Math.max(0, after.freeBytes - before.freeBytes),
		measured: true,
	};
}

/** The confirm guard shared by the driver and its tests. */
export function assertPruneAllowed(targets: PruneTargets, dryRun: boolean, confirm: boolean): void {
	if (targets.unusedVolumes && !dryRun && !confirm) {
		throw new AppError(
			"BAD_REQUEST",
			"Pruning unused volumes deletes data that no container uses right now. Confirm it explicitly.",
		);
	}
}
