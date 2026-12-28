import { MagnifyingGlass, Pause, Play, Trash, X } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { LogViewer } from "@/ui/log-viewer";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { StatusDot } from "@/ui/status-dot";
import {
	ANY,
	EMPTY_FILTERS,
	type FilterState,
	LEVELS,
	mergeRecords,
	type PlatformRecord,
	recentRequestIds,
	recordsToLines,
	toLogInput,
} from "./platform-logs-model";

function useDebounced<T>(value: T, ms: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setDebounced(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return debounced;
}

function PlatformLogs() {
	const trpc = useTRPC();
	const [params, setParams] = useSearchParams();
	const [filters, setFilters] = useState<FilterState>(() => ({
		...EMPTY_FILTERS,
		requestId: params.get("requestId") ?? "",
	}));
	const [records, setRecords] = useState<PlatformRecord[]>([]);
	const [paused, setPaused] = useState(false);
	const [buffered, setBuffered] = useState(0);
	const [following, setFollowing] = useState(true);
	const buffer = useRef<PlatformRecord[]>([]);
	const pausedRef = useRef(false);
	pausedRef.current = paused;

	const debouncedSearch = useDebounced(filters.search, 300);
	const debouncedRequest = useDebounced(filters.requestId, 300);
	const input = useMemo(
		() => toLogInput({ ...filters, search: debouncedSearch, requestId: debouncedRequest }),
		[filters, debouncedSearch, debouncedRequest],
	);

	const modules = useQuery(trpc.logs.platform.modules.queryOptions());
	const history = useQuery({
		...trpc.logs.platform.query.queryOptions({ ...input, limit: 200 }),
		staleTime: 0,
		gcTime: 0,
	});

	// A new filter set replaces what is on screen with that set's history.
	useEffect(() => {
		buffer.current = [];
		setBuffered(0);
		setRecords((history.data?.records as PlatformRecord[] | undefined) ?? []);
	}, [history.data]);

	const sub = useSubscription(
		trpc.logs.platform.tail.subscriptionOptions(input, {
			onData: (batch) => {
				const fresh = batch.records as PlatformRecord[];
				if (pausedRef.current) {
					buffer.current = mergeRecords(buffer.current, fresh);
					setBuffered(buffer.current.length);
				} else {
					setRecords((prev) => mergeRecords(prev, fresh));
				}
			},
		}),
	);

	function resume() {
		const pending = buffer.current;
		buffer.current = [];
		setBuffered(0);
		setPaused(false);
		setRecords((prev) => mergeRecords(prev, pending));
	}

	const lines = useMemo(() => recordsToLines(records), [records]);
	const requestIds = useMemo(() => recentRequestIds(records), [records]);
	const patch = (p: Partial<FilterState>) => setFilters((f) => ({ ...f, ...p }));
	const filtered = Object.keys(toLogInput(filters)).length > 0;

	function setRequestId(id: string) {
		patch({ requestId: id });
		setParams(id ? { requestId: id } : {}, { replace: true });
	}

	const connection =
		sub.status === "pending"
			? { tone: "success" as const, label: paused ? "Paused" : "Live", live: !paused }
			: sub.status === "error"
				? { tone: "danger" as const, label: "Disconnected", live: false }
				: { tone: "warn" as const, label: "Connecting", live: false };

	if (history.isError && records.length === 0) {
		return (
			<ErrorState
				title="Could not load platform logs"
				error={history.error}
				onRetry={() => void history.refetch()}
				retrying={history.isFetching}
			/>
		);
	}

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col">
			<SectionHeader
				id="platform-logs"
				level={1}
				actions={
					<>
						<span className="flex items-center gap-2 text-xs text-muted" role="status">
							<StatusDot tone={connection.tone} live={connection.live} />
							{connection.label}
						</span>
						<Button
							variant="outline"
							leadingIcon={paused ? <Play className="size-4" /> : <Pause className="size-4" />}
							onClick={() => (paused ? resume() : setPaused(true))}
						>
							{paused ? "Resume" : "Pause"}
							{paused && buffered > 0 ? (
								<Badge tone="accent" size="sm" mono>
									+{buffered}
								</Badge>
							) : null}
						</Button>
						<Button
							variant="ghost"
							leadingIcon={<Trash className="size-4" />}
							disabled={records.length === 0}
							onClick={() => setRecords([])}
						>
							Clear view
						</Button>
					</>
				}
			/>

			<search className="mt-6 flex flex-wrap items-end gap-3" aria-label="Filter platform logs">
				<Input
					aria-label="Search log messages"
					placeholder="Search messages and fields"
					wrapperClassName="w-full sm:w-64"
					leading={<MagnifyingGlass className="size-4" />}
					value={filters.search}
					onChange={(e) => patch({ search: e.target.value })}
				/>
				<Select
					className="w-36"
					options={[
						{ value: ANY, label: "All levels" },
						...LEVELS.map((l) => ({ value: l, label: `${l} and up` })),
					]}
					value={filters.level}
					onValueChange={(v) => patch({ level: v })}
				/>
				<Select
					className="w-40"
					options={[
						{ value: ANY, label: "All modules" },
						...(modules.data?.modules ?? []).map((m) => ({ value: m, label: m })),
					]}
					value={filters.module}
					onValueChange={(v) => patch({ module: v })}
				/>
				<Input
					aria-label="Request id"
					mono
					placeholder="Request id"
					wrapperClassName="w-full sm:w-56"
					value={filters.requestId}
					onChange={(e) => setRequestId(e.target.value)}
				/>
				{filtered ? (
					<Button
						variant="ghost"
						leadingIcon={<X className="size-4" />}
						onClick={() => {
							setFilters(EMPTY_FILTERS);
							setParams({}, { replace: true });
						}}
					>
						Clear
					</Button>
				) : null}
			</search>

			{requestIds.length > 0 ? (
				<fieldset className="mt-3 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted">
					<legend className="sr-only">Recent requests</legend>
					<span className="mr-1">Requests in view</span>
					{requestIds.map((id) => (
						<button
							key={id}
							type="button"
							onClick={() => setRequestId(id)}
							className="num rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:border-accent-line hover:text-accent focus-ring"
						>
							{id}
						</button>
					))}
				</fieldset>
			) : null}

			<LogViewer
				className="mt-4"
				label="Platform logs"
				lines={lines}
				following={following && !paused}
				onFollowingChange={setFollowing}
				loading={history.isPending}
				height="calc(100dvh - 22rem)"
				emptyLabel={
					filtered
						? "No log lines match these filters"
						: "No log lines yet. They appear here as the control plane works."
				}
			/>
		</div>
	);
}

export function PlatformLogsPage() {
	return (
		<RequirePermission permission="logs:read">
			<PlatformLogs />
		</RequirePermission>
	);
}
