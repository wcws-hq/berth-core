import { ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	hasUrgentFix,
	type ImageScanSummary,
	type ImageScanView,
	VULN_FINDINGS_MAX,
} from "@wcws/shared";
import { useEffect, useRef, useState } from "react";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Input } from "@/ui/input";
import { Segmented } from "@/ui/segmented";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { toast } from "@/ui/toast";
import { absoluteTime, relativeTime } from "./format";
import {
	type FindingFilter,
	filterFindings,
	findingsCountLine,
	isScanning,
	NO_FILTER,
	SCAN_EXPLAINER,
	SCAN_STALE_NOTE,
	type SeverityFilter,
	scanButton,
	scanText,
	severityChips,
	severityLabel,
} from "./image-scan-model";

const POLL_MS = 4000;

const SEVERITY_OPTIONS: { value: SeverityFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "critical", label: "Critical" },
	{ value: "high", label: "High" },
	{ value: "medium", label: "Medium" },
	{ value: "low", label: "Low" },
];

/** A quiet marker for a critical or high issue that has a published fix. Nothing for any other state. */
export function ScanFixBadge({ scan }: { scan: ImageScanSummary | null | undefined }) {
	if (!hasUrgentFix(scan ?? null)) return null;
	return (
		<Badge size="sm" title="A critical or high issue has a published fix. See Security.">
			Fix available
		</Badge>
	);
}

function Findings({ scan }: { scan: ImageScanView }) {
	const [filter, setFilter] = useState<FindingFilter>(NO_FILTER);
	const shown = filterFindings(scan.findings, filter);
	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-3">
				<Segmented
					label="Severity"
					value={filter.severity}
					onValueChange={(severity) => setFilter((f) => ({ ...f, severity }))}
					options={SEVERITY_OPTIONS}
				/>
				<span className="inline-flex items-center gap-2 text-[13px] text-muted">
					<Checkbox
						id="scan-fixable-only"
						checked={filter.fixableOnly}
						onCheckedChange={(v) => setFilter((f) => ({ ...f, fixableOnly: v === true }))}
					/>
					<label htmlFor="scan-fixable-only">Fixable only</label>
				</span>
				<Input
					aria-label="Search findings"
					placeholder="Search by id or package"
					value={filter.query}
					onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
					wrapperClassName="w-full max-w-[16rem]"
					size="sm"
				/>
			</div>
			<p className="text-xs text-muted">
				{findingsCountLine(shown.length, scan.findings.length, scan.counts, VULN_FINDINGS_MAX)}
			</p>
			{shown.length === 0 ? null : (
				<Table aria-label="Vulnerability findings" containerClassName="max-h-96">
					<TableHeader>
						<TableRow>
							<TableHead>ID</TableHead>
							<TableHead>Package</TableHead>
							<TableHead>Installed</TableHead>
							<TableHead>Fixed in</TableHead>
							<TableHead>Severity</TableHead>
							<TableHead>Title</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{shown.map((f) => (
							<TableRow key={`${f.id}|${f.pkg}|${f.installedVersion}|${f.fixedVersion}`}>
								<TableCell className="num whitespace-nowrap">{f.id}</TableCell>
								<TableCell className="num">{f.pkg}</TableCell>
								<TableCell className="num text-muted">{f.installedVersion ?? "Unknown"}</TableCell>
								<TableCell className="num">
									{f.fixedVersion ?? <span className="text-faint">No fix yet</span>}
								</TableCell>
								<TableCell>{severityLabel(f.severity)}</TableCell>
								<TableCell className="max-w-[22rem] truncate text-muted" title={f.title}>
									{f.title}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</div>
	);
}

/** Security row of a detail page: the last scan, a way to scan again, and the findings it listed. */
export function ImageScanPanel({ serviceId, scan }: { serviceId: string; scan: ImageScanView }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const scanning = isScanning(scan);
	const run = useMutation(trpc.service.scanImage.mutationOptions());
	const wasScanning = useRef(scanning);

	const refresh = () => {
		void queryClient.invalidateQueries(trpc.service.pathFilter());
		void queryClient.invalidateQueries(trpc.database.pathFilter());
	};

	// While a scan runs the service is read again every few seconds; the page's own copy of it updates with this one.
	useQuery(
		trpc.service.get.queryOptions(
			{ id: serviceId },
			{ enabled: scanning, refetchInterval: scanning ? POLL_MS : false },
		),
	);
	// The lists and the other pages learn about the result once, when the scan ends.
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh only closes over stable client objects
	useEffect(() => {
		if (wasScanning.current && !scanning) refresh();
		wasScanning.current = scanning;
	}, [scanning]);

	async function scanNow() {
		try {
			await run.mutateAsync({ id: serviceId });
			refresh();
		} catch (e) {
			toast.error("Could not start the scan", { description: apiError(e).message });
		}
	}

	const button = scanButton(scan, can("service:update"));
	const chips = severityChips(scan);
	return (
		<section
			aria-label="Security"
			className="flex flex-col gap-3 rounded-lg border border-line px-4 py-3"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3 className="flex items-center gap-2 text-[13px] font-medium text-fg">
					<ShieldCheck aria-hidden className="size-4 text-muted" />
					Security
				</h3>
				{button ? (
					<Button
						variant="outline"
						size="sm"
						disabled={button.disabled}
						loading={run.isPending}
						onClick={() => void scanNow()}
					>
						{button.label}
					</Button>
				) : null}
			</div>
			<div className="min-w-0">
				<p className="text-xs leading-relaxed text-muted">{scanText(scan)}</p>
				{scan.stale ? <p className="mt-0.5 text-xs text-muted">{SCAN_STALE_NOTE}</p> : null}
				{scan.scannedAt ? (
					<p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-faint">
						<span title={absoluteTime(scan.scannedAt)}>
							Last scanned {relativeTime(scan.scannedAt)}
						</span>
						{scan.dbUpdatedAt ? (
							<span>Vulnerability database from {absoluteTime(scan.dbUpdatedAt)}</span>
						) : null}
					</p>
				) : null}
			</div>
			{chips.length > 0 ? (
				<ul aria-label="Findings by severity" className="flex flex-wrap gap-1.5">
					{chips.map((c) => (
						<li key={c.severity}>
							<Badge>{c.text}</Badge>
						</li>
					))}
				</ul>
			) : null}
			{scan.findings.length > 0 ? <Findings scan={scan} /> : null}
			<p className="text-xs leading-relaxed text-faint">{SCAN_EXPLAINER}</p>
		</section>
	);
}
