import {
	CheckCircle,
	DownloadSimple,
	ListMagnifyingGlass,
	MagnifyingGlass,
	ShieldCheck,
	WarningOctagon,
	X,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { AUDIT_ACTIONS } from "@wcws/shared";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/code-block";
import { CopyButton } from "@/ui/copy-button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Sheet, SheetContent } from "@/ui/sheet";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { toast } from "@/ui/toast";
import {
	ANY,
	type AuditEntry,
	type AuditFilterState,
	actionLabel,
	actionTone,
	EMPTY_FILTERS,
	entriesToCsv,
	entriesToJson,
	exportFileName,
	hasActiveFilters,
	RESOURCE_TYPES,
	toAuditQuery,
} from "./audit-model";

const timestamp = new Intl.DateTimeFormat(undefined, {
	year: "numeric",
	month: "short",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hour12: false,
});

function useDebounced<T>(value: T, ms: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setDebounced(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return debounced;
}

function downloadFile(name: string, mime: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: mime }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	URL.revokeObjectURL(url);
}

const anyOption = (label: string) => ({ value: ANY, label });

function actorName(e: AuditEntry): string {
	return e.actorLabel ?? (e.actorType === "system" ? "System" : (e.actorId ?? "Unknown"));
}

type VerifyMutation = ReturnType<typeof useVerifyChain>;

function useVerifyChain() {
	const trpc = useTRPC();
	return useMutation(trpc.audit.verifyChain.mutationOptions());
}

function ChainResult({ verify }: { verify: VerifyMutation }) {
	if (verify.isError) {
		return <FormAlert>Verification could not run: {apiError(verify.error).message}</FormAlert>;
	}
	if (!verify.data) return null;
	if (verify.data.valid) {
		return (
			<div
				role="status"
				className="flex items-start gap-2.5 rounded-lg border border-success/30 bg-success-soft px-3 py-2.5 text-[13px] text-success"
			>
				<CheckCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
				<p className="min-w-0">
					Chain intact. <span className="num">{verify.data.entries}</span> entries re-checked from
					the first to the latest.
					{verify.data.headHash ? (
						<>
							{" "}
							Head <span className="num break-all">{verify.data.headHash.slice(0, 16)}</span>
						</>
					) : null}
				</p>
			</div>
		);
	}
	return (
		<div
			role="alert"
			className="flex items-start gap-2.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2.5 text-[13px] text-danger"
		>
			<WarningOctagon aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
			<p className="min-w-0">
				Chain broken at entry <span className="num">{verify.data.brokenAtSeq}</span> (
				{verify.data.reason}). An entry was altered or removed after it was written. Treat this
				instance as tampered with.
			</p>
		</div>
	);
}

function DetailSheet({
	entry,
	onClose,
	onFilter,
}: {
	entry: AuditEntry | null;
	onClose: () => void;
	onFilter: (patch: Partial<AuditFilterState>) => void;
}) {
	const can = useCan();
	return (
		<Sheet open={entry !== null} onOpenChange={(o) => !o && onClose()}>
			{entry ? (
				<SheetContent
					title={actionLabel(entry.action)}
					description={`${entry.action}, ${timestamp.format(new Date(entry.ts))}`}
					width="w-[min(34rem,100vw)]"
				>
					<div className="flex-1 overflow-y-auto px-5 py-4">
						<dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-[13px]">
							<dt className="text-muted">Sequence</dt>
							<dd className="num text-fg">{entry.seq}</dd>
							<dt className="text-muted">Actor</dt>
							<dd className="min-w-0 text-fg">
								<span className="break-words">{actorName(entry)}</span>
								<span className="num mt-0.5 block text-xs text-muted">
									{entry.actorType}
									{entry.actorId ? ` · ${entry.actorId}` : ""}
								</span>
							</dd>
							<dt className="text-muted">Resource</dt>
							<dd className="min-w-0 text-fg">
								<span className="break-words">
									{entry.resourceName ?? entry.resourceId ?? "none"}
								</span>
								<span className="num mt-0.5 block text-xs text-muted">
									{entry.resourceType ?? "none"}
									{entry.resourceId ? ` · ${entry.resourceId}` : ""}
								</span>
							</dd>
							<dt className="text-muted">IP address</dt>
							<dd className="num text-fg">{entry.ip ?? "none"}</dd>
							<dt className="text-muted">Request</dt>
							<dd className="num flex items-center gap-1 break-all text-fg">
								{entry.requestId ?? "none"}
								{entry.requestId ? (
									<CopyButton value={entry.requestId} label="Copy request id" />
								) : null}
							</dd>
							<dt className="text-muted">Hash</dt>
							<dd className="num flex items-start gap-1 break-all text-xs text-fg">
								{entry.hash}
								<CopyButton value={entry.hash} label="Copy hash" />
							</dd>
						</dl>
						<div className="mt-5">
							<h3 className="mb-2 text-[13px] font-medium text-fg">Metadata</h3>
							{entry.metadata && Object.keys(entry.metadata as object).length > 0 ? (
								<CodeBlock code={JSON.stringify(entry.metadata, null, 2)} language="json" wrap />
							) : (
								<p className="text-[13px] text-muted">No metadata was recorded.</p>
							)}
						</div>
						<div className="mt-5 flex flex-wrap gap-2">
							{entry.actorId ? (
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										onFilter({ actorId: entry.actorId ?? ANY });
										onClose();
									}}
								>
									Only this actor
								</Button>
							) : null}
							{entry.resourceType ? (
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										onFilter({ resourceType: entry.resourceType ?? ANY });
										onClose();
									}}
								>
									Only this resource type
								</Button>
							) : null}
							{entry.requestId && can("logs:read") ? (
								<Button asChild size="sm" variant="outline">
									<Link to={`/platform-logs?requestId=${encodeURIComponent(entry.requestId)}`}>
										Platform logs for this request
									</Link>
								</Button>
							) : null}
						</div>
					</div>
				</SheetContent>
			) : null}
		</Sheet>
	);
}

function AuditContent() {
	const trpc = useTRPC();
	const can = useCan();
	const verify = useVerifyChain();
	const [filters, setFilters] = useState<AuditFilterState>(EMPTY_FILTERS);
	const [selected, setSelected] = useState<AuditEntry | null>(null);
	const debouncedSearch = useDebounced(filters.search, 300);
	const applied = useMemo(
		() => toAuditQuery({ ...filters, search: debouncedSearch }),
		[filters, debouncedSearch],
	);
	const patch = (p: Partial<AuditFilterState>) => setFilters((f) => ({ ...f, ...p }));

	const members = useQuery({
		...trpc.org.members.queryOptions({ limit: 100 }),
		enabled: can("member:read"),
	});

	const list = useInfiniteQuery(
		trpc.audit.list.infiniteQueryOptions(
			{ limit: 50, ...(applied.ok ? applied.query : {}) },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: applied.ok },
		),
	);

	const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);

	const actorOptions = [
		anyOption("Anyone"),
		...(members.data?.items.map((m) => ({ value: m.userId, label: m.name || m.email })) ?? []),
	];
	if (filters.actorId !== ANY && !actorOptions.some((o) => o.value === filters.actorId)) {
		actorOptions.push({ value: filters.actorId, label: filters.actorId });
	}

	function exportRows(kind: "json" | "csv") {
		if (rows.length === 0) return;
		downloadFile(
			exportFileName(kind),
			kind === "json" ? "application/json" : "text/csv",
			kind === "json" ? entriesToJson(rows) : entriesToCsv(rows),
		);
		toast.success(`Exported ${rows.length} entries`, {
			description: "Only the rows currently loaded are included.",
		});
	}

	return (
		<div className="mx-auto w-full max-w-[1400px]">
			<SectionHeader
				id="audit"
				level={1}
				actions={
					<>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="outline"
									leadingIcon={<DownloadSimple className="size-4" />}
									disabled={rows.length === 0}
								>
									Export
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem onSelect={() => exportRows("json")}>
									JSON, {rows.length} rows
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={() => exportRows("csv")}>
									CSV, {rows.length} rows
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
						<Button
							variant="tint"
							leadingIcon={<ShieldCheck className="size-4" />}
							loading={verify.isPending}
							loadingLabel="Verifying"
							onClick={() => verify.mutate()}
						>
							Verify chain
						</Button>
					</>
				}
			/>

			{verify.isError || verify.data ? (
				<div className="mt-5">
					<ChainResult verify={verify} />
				</div>
			) : null}

			<search className="mt-6 flex flex-wrap items-end gap-3" aria-label="Filter audit entries">
				<Input
					aria-label="Search actor or resource"
					placeholder="Search actor or resource"
					wrapperClassName="w-full sm:w-64"
					leading={<MagnifyingGlass className="size-4" />}
					value={filters.search}
					onChange={(e) => patch({ search: e.target.value })}
				/>
				<Select
					size="md"
					className="w-48"
					placeholder="Action"
					options={[anyOption("Any action"), ...AUDIT_ACTIONS.map((a) => ({ value: a, label: a }))]}
					value={filters.action}
					onValueChange={(v) => patch({ action: v })}
				/>
				<Select
					className="w-40"
					options={[
						anyOption("Any resource"),
						...RESOURCE_TYPES.map((r) => ({ value: r, label: r })),
					]}
					value={filters.resourceType}
					onValueChange={(v) => patch({ resourceType: v })}
				/>
				{can("member:read") || filters.actorId !== ANY ? (
					<Select
						className="w-44"
						options={actorOptions}
						value={filters.actorId}
						onValueChange={(v) => patch({ actorId: v })}
					/>
				) : null}
				<div className="flex items-center gap-2 text-xs text-muted">
					From
					<Input
						type="date"
						aria-label="From date"
						className="num"
						wrapperClassName="w-36"
						value={filters.from}
						onChange={(e) => patch({ from: e.target.value })}
					/>
				</div>
				<div className="flex items-center gap-2 text-xs text-muted">
					To
					<Input
						type="date"
						aria-label="To date"
						className="num"
						wrapperClassName="w-36"
						value={filters.to}
						onChange={(e) => patch({ to: e.target.value })}
					/>
				</div>
				{hasActiveFilters(filters) ? (
					<Button
						variant="ghost"
						leadingIcon={<X className="size-4" />}
						onClick={() => setFilters(EMPTY_FILTERS)}
					>
						Clear
					</Button>
				) : null}
			</search>
			{!applied.ok ? (
				<FormAlert tone="warn" className="mt-3">
					{applied.error}
				</FormAlert>
			) : null}

			<div className="mt-5">
				{!applied.ok ? null : list.isPending ? (
					<TableSkeleton rows={8} columns={5} />
				) : list.isError ? (
					<ErrorState
						title="Could not load the audit log"
						error={list.error}
						onRetry={() => void list.refetch()}
						retrying={list.isFetching}
					/>
				) : rows.length === 0 ? (
					<EmptyState
						icon={ListMagnifyingGlass}
						tone="security"
						title={
							hasActiveFilters(filters) ? "No entries match these filters" : "No audit entries yet"
						}
						description={
							hasActiveFilters(filters)
								? "Widen the date range or clear a filter."
								: "Actions taken in this organization appear here as they happen."
						}
						actions={
							hasActiveFilters(filters) ? (
								<Button variant="outline" onClick={() => setFilters(EMPTY_FILTERS)}>
									Clear filters
								</Button>
							) : undefined
						}
					/>
				) : (
					<>
						<Table
							aria-label="Audit entries"
							containerClassName="max-h-[calc(100dvh-20rem)] min-h-64"
						>
							<TableHeader>
								<TableRow>
									<TableHead>Time</TableHead>
									<TableHead>Action</TableHead>
									<TableHead>Actor</TableHead>
									<TableHead>Resource</TableHead>
									<TableHead className="max-md:hidden">IP</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{rows.map((e) => (
									<TableRow
										key={e.id}
										interactive
										tabIndex={0}
										onClick={() => setSelected(e)}
										onKeyDown={(ev) => {
											if (ev.key === "Enter" || ev.key === " ") {
												ev.preventDefault();
												setSelected(e);
											}
										}}
									>
										<TableCell mono className="whitespace-nowrap text-muted">
											{timestamp.format(new Date(e.ts))}
										</TableCell>
										<TableCell>
											<Badge tone={actionTone(e.action)} mono title={actionLabel(e.action)}>
												{e.action}
											</Badge>
										</TableCell>
										<TableCell className="max-w-[16rem] truncate">{actorName(e)}</TableCell>
										<TableCell className="max-w-[18rem] truncate">
											<span className="text-fg">{e.resourceName ?? e.resourceId ?? ""}</span>
											{e.resourceType ? (
												<span className="num ml-2 text-xs text-faint">{e.resourceType}</span>
											) : null}
										</TableCell>
										<TableCell mono className="text-muted max-md:hidden">
											{e.ip ?? ""}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
						<LoadMore
							shown={rows.length}
							hasNextPage={Boolean(list.hasNextPage)}
							loading={list.isFetchingNextPage}
							onLoadMore={() => void list.fetchNextPage()}
						/>
					</>
				)}
			</div>
			<DetailSheet entry={selected} onClose={() => setSelected(null)} onFilter={patch} />
		</div>
	);
}

export function AuditPage() {
	return (
		<RequirePermission permission="audit:read">
			<AuditContent />
		</RequirePermission>
	);
}
