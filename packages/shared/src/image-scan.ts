import { z } from "zod";

export const SCAN_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type ScanSeverity = (typeof SCAN_SEVERITIES)[number];
export const ScanSeveritySchema = z.enum(SCAN_SEVERITIES);

/** Findings a result keeps, most severe first. The counts are over every finding, listed or not. */
export const VULN_FINDINGS_MAX = 200;

export const VulnFindingSchema = z.object({
	id: z.string().max(100),
	pkg: z.string().max(200),
	installedVersion: z.string().max(200).nullable(),
	/** The version that fixes it, or null when no fix is published. */
	fixedVersion: z.string().max(200).nullable(),
	severity: ScanSeveritySchema,
	title: z.string().max(200),
});
export type VulnFinding = z.infer<typeof VulnFindingSchema>;

export const SeverityCountsSchema = z.object({
	critical: z.number().int().min(0),
	high: z.number().int().min(0),
	medium: z.number().int().min(0),
	low: z.number().int().min(0),
});
export type SeverityCounts = z.infer<typeof SeverityCountsSchema>;

/** What a node answers to `image.vulnScan`. */
export const VulnScanResultSchema = z.object({
	counts: SeverityCountsSchema,
	/** The part of `counts` that has a published fix. */
	fixable: SeverityCountsSchema,
	findings: z.array(VulnFindingSchema).max(VULN_FINDINGS_MAX),
	/** When the scanner's vulnerability database was built; null when the node could not tell. */
	dbUpdatedAt: z.iso.datetime().nullable(),
});
export type VulnScanResult = z.infer<typeof VulnScanResultSchema>;

export const IMAGE_SCAN_STATES = [
	"unscanned",
	"scanning",
	"clean",
	"found",
	"failed",
	"too_old",
	"unsupported",
] as const;
export type ImageScanState = (typeof IMAGE_SCAN_STATES)[number];

/**
 * What the lists show about the last vulnerability scan of a service's image. `clean` means the scanner knew of no issue,
 * `found` that it listed some. `stale` means a deployment happened after the scan, so it may describe an older image.
 * `too_old` is an agent without the capability; `unsupported` a service that cannot be scanned (a Kubernetes server,
 * no server). `message` explains `failed`, `unsupported` and `too_old`.
 */
export const ImageScanSummarySchema = z.object({
	state: z.enum(IMAGE_SCAN_STATES),
	/** The image the scan was made for, null when there is none yet. */
	image: z.string().nullable(),
	scannedAt: z.iso.datetime().nullable(),
	dbUpdatedAt: z.iso.datetime().nullable(),
	counts: SeverityCountsSchema.nullable(),
	fixable: SeverityCountsSchema.nullable(),
	stale: z.boolean(),
	message: z.string().nullable(),
});
export type ImageScanSummary = z.infer<typeof ImageScanSummarySchema>;

/** The summary with the findings, for a service's own page. */
export const ImageScanViewSchema = ImageScanSummarySchema.extend({
	findings: z.array(VulnFindingSchema).max(VULN_FINDINGS_MAX),
});
export type ImageScanView = z.infer<typeof ImageScanViewSchema>;

export const sumCounts = (c: SeverityCounts): number => c.critical + c.high + c.medium + c.low;

/** Whether a list should flag the service: a critical or high issue with a published fix, in a scan that is not out of date. */
export function hasUrgentFix(
	scan: Pick<ImageScanSummary, "state" | "fixable" | "stale"> | null,
): boolean {
	return (
		scan?.state === "found" &&
		!scan.stale &&
		scan.fixable !== null &&
		scan.fixable.critical + scan.fixable.high > 0
	);
}
