import { Copy, DownloadSimple, MagnifyingGlass, Pause, Play, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { LOG_LIMITS, type LogRange } from "@wcws/shared";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Select } from "@/ui/select";
import { StatusDot } from "@/ui/status-dot";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { ALL_CONTAINERS, LogContainerPicker } from "./LogContainerPicker";
import { LogEventList } from "./LogEventList";
import {
	appendLogChunks,
	applicableClear,
	countNewEvents,
	downloadName,
	filterEvents,
	formatClearTime,
	highlightEvents,
	INITIAL_EVENT_STATE,
	type LevelFilter,
	type LogChunk,
	type LogEvent,
	toPlainText,
	withPending,
} from "./log-events";
import { LOG_LEVELS } from "./log-level";
import { useRawLogs } from "./log-prefs";

const DEFAULT_LIMIT = 200;

const LIMIT_OPTIONS = LOG_LIMITS.map((n) => ({
	value: String(n),
	label: `${n.toLocaleString("en-US")} lines`,
}));

const RANGE_OPTIONS = [
	{ value: "all", label: "All time" },
	{ value: "5m", label: "Last 5 minutes" },
	{ value: "30m", label: "Last 30 minutes" },
	{ value: "1h", label: "Last hour" },
	{ value: "6h", label: "Last 6 hours" },
	{ value: "24h", label: "Last 24 hours" },
];

const LEVEL_OPTIONS = [
	{ value: "all", label: "All" },
	...LOG_LEVELS.map((level) => ({ value: level, label: level })),
];

/** A filter chip: its name in front, the choice behind it. */
function Chip({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex items-center gap-1.5">
			<span aria-hidden className="text-xs whitespace-nowrap text-faint">
				{label}
			</span>
			<Field label={label} hideLabel className="w-36">
				{children}
			</Field>
		</div>
	);
}

/** A button that is an icon alone below 768 px; its words stay for screen readers. */
function Action({
	label,
	icon,
	onClick,
	disabled,
	pressed,
}: {
	label: string;
	icon: ReactNode;
	onClick: () => void;
	disabled?: boolean;
	pressed?: boolean;
}) {
	return (
		<Button
			variant="outline"
			size="sm"
			title={label}
			disabled={disabled}
			aria-pressed={pressed}
			leadingIcon={icon}
			onClick={onClick}
		>
			<span className="max-md:sr-only">{label}</span>
		</Button>
	);
}

/** Owns the subscription: one per container, range and limit, so changing any of them starts a fresh stream. */
function LogFeed({
	serviceId,
	containerId,
	range,
	limit,
	includeCleared,
	onChunk,
	onConnecting,
}: {
	serviceId: string;
	containerId: string;
	range: LogRange | undefined;
	limit: number;
	includeCleared: boolean;
	onChunk: (chunk: LogChunk) => void;
	onConnecting: (connecting: boolean) => void;
}) {
	const trpc = useTRPC();
	const sub = useSubscription(
		trpc.service.logs.subscriptionOptions(
			{
				id: serviceId,
				tail: limit,
				follow: true,
				...(containerId === ALL_CONTAINERS ? {} : { containerId }),
				...(range ? { range } : {}),
				...(includeCleared ? { includeCleared: true } : {}),
			},
			{ onData: onChunk },
		),
	);
	const failed = sub.status === "error";
	const connecting = sub.status === "connecting";
	useEffect(() => onConnecting(connecting), [connecting, onConnecting]);
	return (
		<>
			<p className="flex items-center gap-2 text-xs text-muted" role="status">
				<StatusDot
					tone={failed ? "danger" : connecting ? "warn" : "success"}
					live={!failed && !connecting}
				/>
				{failed ? "Disconnected" : connecting ? "Connecting" : "Streaming live from the node"}
			</p>
			{failed ? (
				<div
					role="alert"
					className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/30 bg-danger-soft/40 px-4 py-3"
				>
					<p className="text-[13px] text-fg">
						{sub.error ? apiError(sub.error).message : "The log stream stopped."}
						<span className="ml-1 text-muted">Logs need a container on an online node.</span>
					</p>
					<Button variant="outline" size="sm" onClick={() => sub.reset()}>
						Reconnect
					</Button>
				</div>
			) : null}
		</>
	);
}

function saveText(name: string, text: string): void {
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	link.click();
	URL.revokeObjectURL(url);
}

/** Clear logs for everyone, after a confirmation that says what it does and what it does not. */
function ClearLogsButton({
	pending,
	onConfirm,
}: {
	pending: boolean;
	onConfirm: () => Promise<void>;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="outline"
					size="sm"
					title="Clear logs"
					leadingIcon={<Trash className="size-4" />}
				>
					<span className="max-md:sr-only">Clear logs</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-80">
				<p className="font-medium text-fg">Clear the logs for everyone?</p>
				<p className="mt-1.5 text-xs leading-relaxed text-muted">
					Older lines are hidden from this view and from other people. The raw container log is not
					deleted until the container is replaced.
				</p>
				<div className="mt-3 flex justify-end gap-2">
					<Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
						Cancel
					</Button>
					<Button
						variant="danger"
						size="sm"
						loading={pending}
						onClick={() => void onConfirm().then(() => setOpen(false))}
					>
						Clear logs
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}

/**
 * The logs of one service: pick a container (or read all replicas merged), narrow by how many lines, how far back
 * and which level, search, pause, copy or download what is on screen. Rows show the engine's own time, a level
 * pill and the message; Raw shows the plain text instead.
 */
export function ContainerLogs({
	serviceId,
	serviceName,
}: {
	serviceId: string;
	serviceName: string;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const rawId = useId();
	const [raw, setRaw] = useRawLogs();
	const [containerId, setContainerId] = useState(ALL_CONTAINERS);
	const [limit, setLimit] = useState(DEFAULT_LIMIT);
	const [range, setRange] = useState<LogRange | "all">("all");
	const [level, setLevel] = useState<LevelFilter>("all");
	const [query, setQuery] = useState("");
	const [state, setState] = useState(INITIAL_EVENT_STATE);
	const [frozen, setFrozen] = useState<LogEvent[] | null>(null);
	const [following, setFollowing] = useState(true);
	const [connecting, setConnecting] = useState(true);
	const [session, setSession] = useState(0);
	const [includeCleared, setIncludeCleared] = useState(false);

	const containerList = useQuery({
		...trpc.service.containers.queryOptions({ id: serviceId }),
		refetchInterval: 15_000,
	});
	const containers = containerList.data?.containers ?? [];
	const clearState = useQuery(trpc.service.logsClearState.queryOptions({ id: serviceId }));
	const appliedClear = applicableClear(
		clearState.data,
		containerId === ALL_CONTAINERS ? undefined : containerId,
	);
	const clear = useMutation(trpc.service.clearLogs.mutationOptions());

	async function clearLogs() {
		try {
			await clear.mutateAsync({
				id: serviceId,
				...(containerId === ALL_CONTAINERS ? {} : { containerId }),
			});
			await queryClient.invalidateQueries(trpc.service.logsClearState.pathFilter());
			setIncludeCleared(false);
			restart();
			toast.success("Logs cleared");
		} catch (e) {
			toast.error("Could not clear the logs", { description: apiError(e).message });
		}
	}
	const selected = containers.find((c) => c.id === containerId);

	// A container that was replaced by a deploy is gone: fall back to all of them.
	useEffect(() => {
		if (containerList.data && containerId !== ALL_CONTAINERS && !selected) {
			setContainerId(ALL_CONTAINERS);
			setState(INITIAL_EVENT_STATE);
			setFrozen(null);
			setSession((n) => n + 1);
		}
	}, [containerList.data, containerId, selected]);

	function restart() {
		setState(INITIAL_EVENT_STATE);
		setFrozen(null);
		setFollowing(true);
		setSession((n) => n + 1);
	}

	const live = useMemo(() => withPending(state, Date.now()), [state]);
	const shown = frozen ?? live;
	const visible = useMemo(() => filterEvents(shown, { level, query }), [shown, level, query]);
	const highlights = useMemo(() => highlightEvents(visible, query), [visible, query]);
	const newCount = frozen ? countNewEvents(frozen, live) : 0;
	const searching = query.trim() !== "";

	async function copy() {
		try {
			await navigator.clipboard.writeText(toPlainText(visible));
			toast.success(`Copied ${visible.length} ${visible.length === 1 ? "event" : "events"}`);
		} catch {
			toast.error("Could not copy", {
				description: "The browser did not allow access to the clipboard.",
			});
		}
	}

	function download() {
		saveText(
			downloadName(serviceName, selected?.name ?? "all", new Date()),
			`${toPlainText(visible)}\n`,
		);
	}

	return (
		<section aria-label="Container logs" className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<LogContainerPicker
					containers={containers}
					value={containerId}
					loading={containerList.isPending}
					onValueChange={(next) => {
						setContainerId(next);
						restart();
					}}
				/>
				<label htmlFor={rawId} className="flex items-center gap-2 text-xs text-muted">
					<Switch id={rawId} checked={raw} onCheckedChange={setRaw} />
					Raw
				</label>
			</div>

			<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
				<Chip label="Limit to">
					<Select
						size="sm"
						options={LIMIT_OPTIONS}
						value={String(limit)}
						onValueChange={(next) => {
							setLimit(Number(next));
							restart();
						}}
					/>
				</Chip>
				<Chip label="Time range">
					<Select
						size="sm"
						options={RANGE_OPTIONS}
						value={range}
						onValueChange={(next) => {
							setRange(next as LogRange | "all");
							restart();
						}}
					/>
				</Chip>
				<Chip label="Log type">
					<Select
						size="sm"
						options={LEVEL_OPTIONS}
						value={level}
						onValueChange={(next) => setLevel(next as LevelFilter)}
					/>
				</Chip>
			</div>

			<div className="flex flex-wrap items-center gap-2">
				<Input
					type="search"
					aria-label="Search logs"
					placeholder="Search logs..."
					size="sm"
					leading={<MagnifyingGlass aria-hidden className="size-3.5" />}
					wrapperClassName="w-full sm:w-72"
					autoComplete="off"
					spellCheck={false}
					value={query}
					onChange={(e) => setQuery(e.target.value)}
				/>
				{searching ? (
					<span aria-live="polite" className="num text-xs text-muted">
						{highlights.count.toLocaleString("en-US")}{" "}
						{highlights.count === 1 ? "match" : "matches"}
					</span>
				) : null}
				<div className="flex flex-wrap items-center gap-2 sm:ml-auto">
					<Action
						label={frozen ? "Resume" : "Pause"}
						pressed={frozen !== null}
						icon={frozen ? <Play className="size-4" /> : <Pause className="size-4" />}
						onClick={() => {
							if (frozen) {
								setFrozen(null);
								setFollowing(true);
							} else {
								setFrozen(live);
							}
						}}
					/>
					<Action
						label="Copy"
						icon={<Copy className="size-4" />}
						disabled={visible.length === 0}
						onClick={() => void copy()}
					/>
					<Action
						label="Download logs"
						icon={<DownloadSimple className="size-4" />}
						disabled={visible.length === 0}
						onClick={download}
					/>
					{can("service:update") ? (
						<ClearLogsButton pending={clear.isPending} onConfirm={clearLogs} />
					) : null}
				</div>
			</div>

			{appliedClear ? (
				<div
					role="status"
					className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-surface-1 px-3.5 py-2 text-[13px] text-muted"
				>
					<span>
						Logs before {formatClearTime(appliedClear.clearedAt)} were cleared by{" "}
						{appliedClear.clearedBy ?? "someone"}.
					</span>
					<Button
						variant="link"
						onClick={() => {
							setIncludeCleared((on) => !on);
							restart();
						}}
					>
						{includeCleared ? "Hide cleared logs" : "Show cleared logs"}
					</Button>
				</div>
			) : null}

			<LogFeed
				key={`${serviceId}-${containerId}-${range}-${limit}-${includeCleared}-${session}`}
				serviceId={serviceId}
				containerId={containerId}
				range={range === "all" ? undefined : range}
				limit={limit}
				includeCleared={includeCleared}
				onChunk={(chunk) => setState((prev) => appendLogChunks(prev, [chunk], Date.now(), limit))}
				onConnecting={setConnecting}
			/>

			<div className="relative flex h-[min(62dvh,560px)] min-h-64 flex-col overflow-hidden rounded-lg border bg-bg">
				<LogEventList
					events={visible}
					raw={raw}
					highlights={highlights}
					following={following}
					onFollowingChange={setFollowing}
					loading={connecting && state.events.length === 0}
					emptyLabel={
						shown.length > 0
							? "No lines match the filters."
							: "No output yet. New lines appear here as the container writes them."
					}
					label="Container logs"
				/>
				{frozen && newCount > 0 ? (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => {
							setFrozen(null);
							setFollowing(true);
						}}
						className="absolute top-3 left-1/2 z-10 -translate-x-1/2 rounded-full border-accent-line bg-surface-2 shadow-pop"
					>
						{newCount.toLocaleString("en-US")} new {newCount === 1 ? "line" : "lines"}
					</Button>
				) : null}
			</div>
		</section>
	);
}
