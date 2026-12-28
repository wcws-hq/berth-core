import { z } from "zod";
import { RuntimeKindSchema } from "./enums";

/** Longest list a node reports; the rest is counted in `truncated`. */
export const MAX_RESOURCE_ITEMS = 1000;
/** Longest list of removed or failed items a prune reports. */
export const MAX_PRUNE_ITEMS = 500;

/**
 * What a prune may remove. Every flag is explicit (no defaults) so a caller can never prune something it
 * did not name. Every target skips anything a container uses and anything younger than its grace period. All
 * but `untaggedImages` only ever touch resources that carry the Berth managed label; `untaggedImages` also
 * removes nameless images that Berth did not build, because a build leftover has no label to go by.
 */
export const PruneTargetsSchema = z.object({
	untaggedImages: z.boolean(),
	danglingImages: z.boolean(),
	unusedImages: z.boolean(),
	buildCache: z.boolean(),
	stoppedContainers: z.boolean(),
	unusedVolumes: z.boolean(),
});
export type PruneTargets = z.infer<typeof PruneTargetsSchema>;

/**
 * Targets as stored before `untaggedImages` existed. A schedule saved then never asked for it, so a missing key
 * reads as false: a stored schedule must not start removing something it was not set up to remove.
 */
export type StoredPruneTargets = Omit<PruneTargets, "untaggedImages"> & {
	untaggedImages?: boolean;
};

export function readStoredTargets(stored: StoredPruneTargets): PruneTargets {
	return { ...stored, untaggedImages: stored.untaggedImages ?? false };
}

export const PRUNE_TARGET_KEYS = [
	"untaggedImages",
	"danglingImages",
	"unusedImages",
	"buildCache",
	"stoppedContainers",
	"unusedVolumes",
] as const satisfies readonly (keyof PruneTargets)[];

export function anyPruneTarget(targets: PruneTargets): boolean {
	return PRUNE_TARGET_KEYS.some((k) => targets[k]);
}

const Bytes = z.number().min(0);

export const ContainerSummarySchema = z.object({
	id: z.string().max(80),
	name: z.string().max(256),
	image: z.string().max(512),
	state: z.string().max(32),
	status: z.string().max(256),
	/** Carries the `wcws.io/managed` label. */
	managed: z.boolean(),
	/** The workload a managed container belongs to. */
	workload: z
		.object({
			workloadId: z.string().max(80),
			org: z.string().max(80),
			project: z.string().max(80),
			environment: z.string().max(80),
			name: z.string().max(80),
		})
		.nullable(),
	labelCount: z.number().int().min(0),
	/** Only the `wcws.io/*` labels; other labels are counted, never copied. */
	labels: z.record(z.string().max(128), z.string().max(256)),
	cpuMillis: z.number().min(0).nullable(),
	memoryMiB: z.number().min(0).nullable(),
	createdAt: z.string().nullable(),
});
export type ContainerSummary = z.infer<typeof ContainerSummarySchema>;

export const ImageSummarySchema = z.object({
	id: z.string().max(80),
	tags: z.array(z.string().max(512)).max(32),
	sizeBytes: Bytes,
	inUse: z.boolean(),
	managed: z.boolean(),
	dangling: z.boolean(),
	createdAt: z.string().nullable(),
});
export type ImageSummary = z.infer<typeof ImageSummarySchema>;

export const VolumeSummarySchema = z.object({
	name: z.string().max(256),
	/** Null when the engine does not report a size. */
	sizeBytes: Bytes.nullable(),
	inUse: z.boolean(),
	managed: z.boolean(),
	workloadId: z.string().max(80).nullable(),
	createdAt: z.string().nullable(),
});
export type VolumeSummary = z.infer<typeof VolumeSummarySchema>;

export const NetworkSummarySchema = z.object({
	id: z.string().max(80),
	name: z.string().max(256),
	driver: z.string().max(64),
	scope: z.string().max(32),
	managed: z.boolean(),
	containers: z.number().int().min(0),
});

const UsageSchema = z.object({
	count: z.number().int().min(0),
	sizeBytes: Bytes,
	/** What a cleanup would certainly free; for images shared layers make it a lower bound. */
	reclaimableBytes: Bytes,
	/** The most a cleanup could free. Equal to `reclaimableBytes` when the figure is exact; missing from older agents. */
	reclaimableMaxBytes: Bytes.optional(),
});

export const DiskUsageSchema = z.object({
	images: UsageSchema,
	containers: UsageSchema,
	volumes: UsageSchema,
	buildCache: UsageSchema,
	totalBytes: Bytes,
});
export type DiskUsage = z.infer<typeof DiskUsageSchema>;

export const KubernetesSummarySchema = z.object({
	namespaces: z
		.array(
			z.object({
				name: z.string().max(128),
				managed: z.boolean(),
				pods: z.number().int().min(0),
				pvcs: z.number().int().min(0),
			}),
		)
		.max(MAX_RESOURCE_ITEMS),
	pods: z
		.array(
			z.object({
				namespace: z.string().max(128),
				name: z.string().max(256),
				phase: z.string().max(32),
				ready: z.string().max(16),
				restarts: z.number().int().min(0),
				node: z.string().max(256).nullable(),
			}),
		)
		.max(MAX_RESOURCE_ITEMS),
	pvcs: z
		.array(
			z.object({
				namespace: z.string().max(128),
				name: z.string().max(256),
				phase: z.string().max(32),
				storageClass: z.string().max(128).nullable(),
				requestedBytes: Bytes.nullable(),
			}),
		)
		.max(MAX_RESOURCE_ITEMS),
});
export type KubernetesSummary = z.infer<typeof KubernetesSummarySchema>;

export const NodeResourcesSchema = z.object({
	runtime: RuntimeKindSchema,
	/** True when a list was cut at `MAX_RESOURCE_ITEMS`. */
	truncated: z.boolean(),
	containers: z.array(ContainerSummarySchema).max(MAX_RESOURCE_ITEMS),
	images: z.array(ImageSummarySchema).max(MAX_RESOURCE_ITEMS),
	volumes: z.array(VolumeSummarySchema).max(MAX_RESOURCE_ITEMS),
	networks: z.array(NetworkSummarySchema).max(MAX_RESOURCE_ITEMS),
	disk: DiskUsageSchema.nullable(),
	/** Present for Kubernetes nodes, which report a summary instead of engine objects. */
	kubernetes: KubernetesSummarySchema.nullable(),
});
export type NodeResources = z.infer<typeof NodeResourcesSchema>;

export const RemovedItemSchema = z.object({
	id: z.string().max(256),
	name: z.string().max(512),
	sizeBytes: Bytes.nullable(),
});
export type RemovedItem = z.infer<typeof RemovedItemSchema>;

export const PruneResultSchema = z.object({
	/** True when nothing was removed and the lists say what would be. */
	dryRun: z.boolean(),
	/**
	 * What the cleanup frees. After a real run it is the free space of the Docker disk measured before and
	 * after (`measured`); otherwise it is the lower bound of the estimate, because image sizes overlap when
	 * layers are shared.
	 */
	reclaimedBytes: Bytes,
	/** The most the removed or listed items could free: the sum of their sizes, which counts shared layers twice. Missing from older agents. */
	reclaimedMaxBytes: Bytes.optional(),
	/** True when `reclaimedBytes` was measured on the disk. */
	measured: z.boolean().default(false),
	/** Why a real run could not measure the disk, when it could not. Absent when it did, and on dry runs. */
	measuredNote: z.string().max(300).optional(),
	images: z.array(RemovedItemSchema).max(MAX_PRUNE_ITEMS),
	containers: z.array(RemovedItemSchema).max(MAX_PRUNE_ITEMS),
	volumes: z.array(RemovedItemSchema).max(MAX_PRUNE_ITEMS),
	buildCache: z.object({ records: z.number().int().min(0), reclaimedBytes: Bytes }).nullable(),
	/** Items that were candidates but could not be removed (for example they became in use meanwhile). */
	failed: z
		.array(
			z.object({
				kind: z.enum(["image", "container", "volume", "buildCache"]),
				name: z.string().max(512),
				reason: z.string().max(300),
			}),
		)
		.max(MAX_PRUNE_ITEMS),
	/** True when a list was cut at `MAX_PRUNE_ITEMS` (the totals still count everything). */
	truncated: z.boolean(),
});
export type PruneResult = z.infer<typeof PruneResultSchema>;

/** Why a server that still runs apps or databases cannot be deleted; the API refuses with it and the page shows it. */
export function nodeInUseMessage(count: number): string {
	return count === 1
		? "1 app or database still runs on this server. Remove or move it first."
		: `${count} apps and databases still run on this server. Remove or move them first.`;
}
