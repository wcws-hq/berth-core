import {
	anyPruneTarget,
	PRUNE_TARGET_KEYS,
	type PruneResult,
	type PruneTargets,
} from "@wcws/shared";
import { type CronPolicy, cronError } from "@/features/backups/cron-model";
import { formatBytes } from "@/features/runtime/metrics-model";

/** The API refuses a cleanup schedule that can fire more often than hourly. */
export const CLEANUP_CRON_POLICY: CronPolicy = { minIntervalMs: 60 * 60_000, noun: "Cleanups" };

/** Typed by a person before unused volumes are removed; it becomes the API's `confirm: true`. */
export const VOLUME_CONFIRM_TEXT = "delete volumes";

export const NO_TARGETS: PruneTargets = {
	untaggedImages: false,
	danglingImages: false,
	unusedImages: false,
	buildCache: false,
	stoppedContainers: false,
	unusedVolumes: false,
};

export interface PruneTargetInfo {
	label: string;
	description: string;
	/** Removing it deletes data, so it needs an explicit confirmation. */
	destructive?: boolean;
	/** Only offered on nodes that build images. */
	needsBuild?: boolean;
}

export const PRUNE_TARGET_INFO: Record<keyof PruneTargets, PruneTargetInfo> = {
	untaggedImages: {
		label: "Untagged images",
		description: "Leftovers from builds that have no name and no container. Safe to remove.",
	},
	danglingImages: {
		label: "Dangling images",
		description: "Untagged images that Berth built. Already included in untagged images.",
	},
	unusedImages: {
		label: "Unused images",
		description: "Images built by Berth that no container uses. Pulled images are kept.",
	},
	stoppedContainers: {
		label: "Stopped containers",
		description:
			"Exited containers of removed services. The latest revision of a stopped service stays.",
	},
	buildCache: {
		label: "Build cache",
		description:
			"The whole build cache of this engine, including builds that are not from Berth. Only on nodes that build.",
		needsBuild: true,
	},
	unusedVolumes: {
		label: "Unused volumes",
		description: "Volumes that no container uses right now. Their data is deleted.",
		destructive: true,
	},
};

/** Targets in the order the form lists them. */
export const PRUNE_TARGET_ORDER: readonly (keyof PruneTargets)[] = [
	"untaggedImages",
	"danglingImages",
	"unusedImages",
	"stoppedContainers",
	"buildCache",
	"unusedVolumes",
];

/** Stable text for comparing two target sets: a preview is only valid for the targets it was made with. */
const targetsKey = (targets: PruneTargets): string =>
	PRUNE_TARGET_KEYS.map((k) => (targets[k] ? "1" : "0")).join("");

export const sameTargets = (a: PruneTargets, b: PruneTargets): boolean =>
	targetsKey(a) === targetsKey(b);

export function selectedTargetLabels(targets: PruneTargets): string[] {
	return PRUNE_TARGET_ORDER.filter((k) => targets[k]).map((k) => PRUNE_TARGET_INFO[k].label);
}

/* ------------------------------------------------------------------ preview */

interface PruneLine {
	kind: "images" | "containers" | "volumes" | "buildCache";
	label: string;
	count: number;
	/** Null when the engine reports no size for these items. */
	bytes: number | null;
	items: readonly { id: string; name: string; sizeBytes: number | null }[];
}

export interface PruneSummary {
	lines: readonly PruneLine[];
	/** Items that would be (or were) removed. */
	totalItems: number;
	reclaimedBytes: number;
	/** The most the cleanup could free; the same as `reclaimedBytes` when the figure is exact. */
	reclaimedMaxBytes: number;
	/** `reclaimedBytes` was measured on the disk after a real run. */
	measured: boolean;
	failed: number;
	truncated: boolean;
	empty: boolean;
	/** "Would remove 12 items and free about 1.4 GiB" or the past tense for a real run. */
	headline: string;
}

const sumKnown = (items: readonly { sizeBytes: number | null }[]): number | null => {
	let total = 0;
	let any = false;
	for (const i of items) {
		if (i.sizeBytes !== null) {
			total += i.sizeBytes;
			any = true;
		}
	}
	return any ? total : null;
};

/**
 * A size that may not be exact because images share layers: "1.4 GiB" when it is, "1.2 GiB to 9.8 GiB" when a
 * certain minimum is known as well, and "at most about 9.8 GiB" when only the upper limit is.
 */
export function formatRange(low: number, high: number): string {
	if (high <= low) return formatBytes(low);
	return low > 0
		? `${formatBytes(low)} to ${formatBytes(high)}`
		: `at most about ${formatBytes(high)}`;
}

/** The tail of a headline: what a cleanup frees, or freed. A figure measured on the disk is stated as such. */
function describeReclaim(
	result: Pick<PruneResult, "dryRun" | "measured">,
	low: number,
	high: number,
): string {
	if (high === 0) return "";
	if (result.measured) return ` and freed ${formatBytes(low)} on the disk`;
	if (high <= low) return ` and ${result.dryRun ? "free about" : "freed"} ${formatBytes(low)}`;
	const verb = result.dryRun ? "free" : "freed";
	return low > 0
		? ` and ${verb} at least ${formatBytes(low)}, at most about ${formatBytes(high)}`
		: ` and ${verb} an amount that is not known, at most about ${formatBytes(high)}`;
}

/** The dry run or the result of a prune as the lines the UI shows, without empty kinds. */
export function summarizePrune(result: PruneResult): PruneSummary {
	const all: PruneLine[] = [
		{
			kind: "containers",
			label: "Stopped containers",
			count: result.containers.length,
			bytes: sumKnown(result.containers),
			items: result.containers,
		},
		{
			kind: "images",
			label: "Images",
			count: result.images.length,
			bytes: sumKnown(result.images),
			items: result.images,
		},
		{
			kind: "volumes",
			label: "Volumes",
			count: result.volumes.length,
			bytes: sumKnown(result.volumes),
			items: result.volumes,
		},
		{
			kind: "buildCache",
			label: "Build cache records",
			count: result.buildCache?.records ?? 0,
			bytes: result.buildCache?.reclaimedBytes ?? null,
			items: [],
		},
	];
	const lines = all.filter((l) => l.count > 0);
	const totalItems = lines.reduce((n, l) => n + l.count, 0);
	const empty = totalItems === 0;
	const verb = result.dryRun ? "Would remove" : "Removed";
	const high = Math.max(result.reclaimedBytes, result.reclaimedMaxBytes ?? 0);
	const headline = empty
		? "Nothing to clean up"
		: `${verb} ${totalItems} ${totalItems === 1 ? "item" : "items"}${describeReclaim(
				result,
				result.reclaimedBytes,
				high,
			)}`;
	return {
		lines,
		totalItems,
		reclaimedBytes: result.reclaimedBytes,
		reclaimedMaxBytes: high,
		measured: result.measured,
		failed: result.failed.length,
		truncated: result.truncated,
		empty,
		headline,
	};
}

/* --------------------------------------------------------------------- form */

export interface CleanupFormValues {
	targets: PruneTargets;
	cron: string;
	enabled: boolean;
	/** Ticked for a schedule that includes unused volumes: it stores the explicit confirmation. */
	confirmVolumes: boolean;
}

const DEFAULT_CLEANUP_CRON = "0 3 * * 0";

export function defaultCleanupForm(): CleanupFormValues {
	return {
		targets: {
			...NO_TARGETS,
			untaggedImages: true,
			danglingImages: true,
			stoppedContainers: true,
		},
		cron: DEFAULT_CLEANUP_CRON,
		enabled: true,
		confirmVolumes: false,
	};
}

export type CleanupFormErrors = Partial<Record<"targets" | "cron" | "confirmVolumes", string>>;

export function validateCleanupForm(
	values: CleanupFormValues,
	options: { canBuild: boolean },
	now: Date = new Date(),
): CleanupFormErrors {
	const errors: CleanupFormErrors = {};
	if (!anyPruneTarget(values.targets)) errors.targets = "Choose at least one kind of resource.";
	else if (values.targets.buildCache && !options.canBuild) {
		errors.targets = "This node does not build images, so it has no build cache.";
	}
	const cron = cronError(values.cron, now, CLEANUP_CRON_POLICY);
	if (cron) errors.cron = cron;
	if (values.targets.unusedVolumes && !values.confirmVolumes) {
		errors.confirmVolumes = "Confirm that unused volumes may be deleted.";
	}
	return errors;
}

export interface CleanupScheduleBody {
	id: string;
	cron: string;
	targets: PruneTargets;
	enabled: boolean;
	confirm: boolean;
}

/** Call only after `validateCleanupForm` returned no errors. */
export function toScheduleBody(nodeId: string, values: CleanupFormValues): CleanupScheduleBody {
	return {
		id: nodeId,
		cron: values.cron.trim(),
		targets: { ...values.targets },
		enabled: values.enabled,
		confirm: values.targets.unusedVolumes && values.confirmVolumes,
	};
}

/**
 * A stored schedule back into the form. The stored confirmation is not kept by the API, so a schedule with
 * volumes must be confirmed again when it is edited.
 */
export function scheduleToForm(
	schedule: { cron: string; targets: PruneTargets; enabled: boolean } | null,
): CleanupFormValues {
	if (schedule === null) return defaultCleanupForm();
	return {
		targets: { ...schedule.targets },
		cron: schedule.cron,
		enabled: schedule.enabled,
		confirmVolumes: false,
	};
}

export interface PruneBody {
	id: string;
	targets: PruneTargets;
	dryRun: boolean;
	confirm: boolean;
}

/** What the prune call carries. `confirm` is true only for a real run whose typed phrase matched. */
export function toPruneBody(
	nodeId: string,
	targets: PruneTargets,
	mode: { dryRun: true } | { dryRun: false; typed: string },
): PruneBody {
	if (mode.dryRun) return { id: nodeId, targets: { ...targets }, dryRun: true, confirm: false };
	return {
		id: nodeId,
		targets: { ...targets },
		dryRun: false,
		confirm: targets.unusedVolumes && mode.typed === VOLUME_CONFIRM_TEXT,
	};
}

/** True when a real run may start: a preview for exactly these targets exists, and volumes are confirmed. */
export function canRunPrune(
	targets: PruneTargets,
	previewedTargets: PruneTargets | null,
	typed: string,
): boolean {
	if (!anyPruneTarget(targets)) return false;
	if (previewedTargets === null || !sameTargets(targets, previewedTargets)) return false;
	return !targets.unusedVolumes || typed === VOLUME_CONFIRM_TEXT;
}

/* ------------------------------------------------------------------- search */

/** Rows whose searchable text contains every word of the query. An empty query keeps all rows. */
export function filterRows<T>(rows: readonly T[], query: string, text: (row: T) => string): T[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...rows];
	return rows.filter((row) => {
		const haystack = text(row).toLowerCase();
		return words.every((w) => haystack.includes(w));
	});
}

/* --------------------------------------------------------------- disk usage */

export interface UsageBar {
	id: "images" | "containers" | "volumes" | "buildCache";
	label: string;
	count: number;
	sizeBytes: number;
	/** What a cleanup would certainly free. */
	reclaimableBytes: number;
	/** The most it could free; more than `reclaimableBytes` when shared layers make the figure uncertain. */
	reclaimableMaxBytes: number;
	/** Share of the total, 0 to 100. */
	percent: number;
	/** Share of this bar that would certainly be reclaimed, 0 to 100. */
	reclaimablePercent: number;
	/** Share of this bar that could be reclaimed at most, 0 to 100. */
	reclaimableMaxPercent: number;
}

interface UsageLike {
	count: number;
	sizeBytes: number;
	reclaimableBytes: number;
	/** Missing from older agents: the figure is then exact. */
	reclaimableMaxBytes?: number | undefined;
}

interface DiskUsageLike {
	images: UsageLike;
	containers: UsageLike;
	volumes: UsageLike;
	buildCache: UsageLike;
}

const USAGE_LABELS: readonly { id: UsageBar["id"]; label: string }[] = [
	{ id: "images", label: "Images" },
	{ id: "volumes", label: "Volumes" },
	{ id: "containers", label: "Containers" },
	{ id: "buildCache", label: "Build cache" },
];

const percentOf = (part: number, whole: number): number =>
	whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0;

/**
 * Bars sized against the largest category so small ones stay visible, with what can be freed as a range and what
 * is certainly in use: the part of the disk that no cleanup could free.
 */
export function usageBars(disk: DiskUsageLike): {
	bars: UsageBar[];
	reclaimableBytes: number;
	reclaimableMaxBytes: number;
	inUseBytes: number;
} {
	const rows = USAGE_LABELS.map((l) => {
		const usage = disk[l.id];
		return {
			...l,
			...usage,
			max: Math.max(usage.reclaimableBytes, usage.reclaimableMaxBytes ?? 0),
		};
	});
	const largest = Math.max(1, ...rows.map((r) => r.sizeBytes));
	const bars = rows.map((r) => ({
		id: r.id,
		label: r.label,
		count: r.count,
		sizeBytes: r.sizeBytes,
		reclaimableBytes: r.reclaimableBytes,
		reclaimableMaxBytes: r.max,
		percent: Math.round((r.sizeBytes / largest) * 100),
		reclaimablePercent: percentOf(r.reclaimableBytes, r.sizeBytes),
		reclaimableMaxPercent: percentOf(r.max, r.sizeBytes),
	}));
	const reclaimableMaxBytes = rows.reduce((n, r) => n + r.max, 0);
	return {
		bars,
		reclaimableBytes: rows.reduce((n, r) => n + r.reclaimableBytes, 0),
		reclaimableMaxBytes,
		inUseBytes: Math.max(0, rows.reduce((n, r) => n + r.sizeBytes, 0) - reclaimableMaxBytes),
	};
}

/* ------------------------------------------------------------------ history */

export type CleanupRunStatus = "running" | "succeeded" | "failed" | "skipped";

export const CLEANUP_STATUS: Record<
	CleanupRunStatus,
	{ label: string; tone: "accent" | "success" | "danger" | "muted" }
> = {
	running: { label: "Running", tone: "accent" },
	succeeded: { label: "Succeeded", tone: "success" },
	failed: { label: "Failed", tone: "danger" },
	skipped: { label: "Skipped", tone: "muted" },
};

interface RunSummaryLike {
	images: number;
	containers: number;
	volumes: number;
	buildCacheRecords: number;
	failed: number;
	/** Missing on runs recorded before freed space was measured. */
	measured?: boolean | undefined;
	/** Why the disk could not be read, for a run that was not measured. */
	measuredNote?: string | undefined;
}

/**
 * The freed-space cell of a history row. A measured figure is shown as it is. A run that tried and could not
 * measure says why (`measuredNote`) and only has a certain minimum, which is shown as one, or nothing. Any other
 * run carries an estimate, marked as one.
 */
export function describeFreed(
	reclaimedBytes: number | null,
	summary: RunSummaryLike | null,
): string {
	if (reclaimedBytes === null) return "-";
	if (summary?.measured === true) return formatBytes(reclaimedBytes);
	// Runs from 0.5.3 and 0.5.4 that were not measured reported an estimate as a minimum: only a note vouches for it.
	if (summary?.measuredNote) {
		return reclaimedBytes > 0 ? `at least ${formatBytes(reclaimedBytes)}` : "not measured";
	}
	return `about ${formatBytes(reclaimedBytes)}`;
}

/** "2 images, 1 container, 3 build cache records", or "Nothing removed" for a run that found nothing. */
export function describeRunSummary(summary: RunSummaryLike | null): string {
	if (summary === null) return "";
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	const parts = [
		summary.images > 0 ? plural(summary.images, "image", "images") : "",
		summary.containers > 0 ? plural(summary.containers, "container", "containers") : "",
		summary.volumes > 0 ? plural(summary.volumes, "volume", "volumes") : "",
		summary.buildCacheRecords > 0
			? plural(summary.buildCacheRecords, "build cache record", "build cache records")
			: "",
	].filter((p) => p !== "");
	const text = parts.length === 0 ? "Nothing removed" : parts.join(", ");
	return summary.failed > 0 ? `${text}, ${summary.failed} failed` : text;
}
