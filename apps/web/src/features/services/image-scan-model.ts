import {
	type ImageScanSummary,
	SCAN_SEVERITIES,
	type ScanSeverity,
	type SeverityCounts,
	sumCounts,
	type VulnFinding,
} from "@wcws/shared";

export type SeverityFilter = "all" | ScanSeverity;

export interface FindingFilter {
	severity: SeverityFilter;
	fixableOnly: boolean;
	query: string;
}

export const NO_FILTER: FindingFilter = { severity: "all", fixableOnly: false, query: "" };

export const SCAN_STALE_NOTE = "Scanned before the last deployment, scan again.";

export const SCAN_EXPLAINER =
	"A scan lists known issues in the packages inside the image, from a public vulnerability database. It does not look at your own code, it cannot find unknown problems, and a clean result is not a guarantee.";

const RANK: Record<ScanSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export const severityLabel = (s: ScanSeverity): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Whether a scan is running right now, which is when the screens poll. */
export const isScanning = (scan: Pick<ImageScanSummary, "state">): boolean =>
	scan.state === "scanning";

/** The findings that pass every filter, most severe first. The sort is stable, so the scanner's order holds within a severity. */
export function filterFindings(
	findings: readonly VulnFinding[],
	filter: FindingFilter,
): VulnFinding[] {
	const query = filter.query.trim().toLowerCase();
	return findings
		.filter(
			(f) =>
				(filter.severity === "all" || f.severity === filter.severity) &&
				(!filter.fixableOnly || f.fixedVersion !== null) &&
				(query === "" || f.id.toLowerCase().includes(query) || f.pkg.toLowerCase().includes(query)),
		)
		.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

/** "Showing 3 of 40 listed." plus, when the scanner found more than it kept, how many it reports in total. */
export function findingsCountLine(
	shown: number,
	listed: number,
	counts: SeverityCounts | null,
	max: number,
): string {
	const base = `Showing ${shown} of ${listed} listed.`;
	const total = counts ? sumCounts(counts) : listed;
	return total > listed
		? `${base} The scanner reports ${total} in total; the list keeps the most severe ${max}.`
		: base;
}

export interface SeverityChip {
	severity: ScanSeverity;
	/** "12 high" or "12 high, 9 fixable". */
	text: string;
}

export function severityChips(scan: Pick<ImageScanSummary, "counts" | "fixable">): SeverityChip[] {
	const { counts, fixable } = scan;
	if (!counts) return [];
	return SCAN_SEVERITIES.map((severity) => {
		const fix = fixable?.[severity] ?? 0;
		return {
			severity,
			text: `${counts[severity]} ${severity}${fix > 0 ? `, ${fix} fixable` : ""}`,
		};
	});
}

/** The plain line under the heading: what the state means. */
export function scanText(scan: ImageScanSummary): string {
	switch (scan.state) {
		case "unscanned":
			return scan.message ?? "Not scanned yet.";
		case "scanning":
			return "Scanning. This can take several minutes, and the first scan on a server downloads the scanner.";
		case "clean":
			return "No known issues found.";
		case "found":
			return "Known issues were found in the packages of this image.";
		case "too_old":
			return "This server's agent is too old to scan images. Update the agent first.";
		case "failed":
			return scan.message ?? "The last scan failed.";
		case "unsupported":
			return scan.message ?? "This service cannot be scanned.";
	}
}

/** The Scan now button: absent when the user may not scan or the service cannot be scanned, disabled while a scan runs. */
export function scanButton(
	scan: ImageScanSummary,
	mayUpdate: boolean,
): { label: string; disabled: boolean } | null {
	if (!mayUpdate || scan.state === "too_old" || scan.state === "unsupported") return null;
	return scan.state === "scanning"
		? { label: "Scanning...", disabled: true }
		: { label: "Scan now", disabled: false };
}
