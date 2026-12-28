import { HardDrives, Plus } from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { SERIES_QUERY_OPTIONS, useSeriesWindow } from "@/features/runtime/MetricsCharts";
import { formatBytes, formatPercent, present } from "@/features/runtime/metrics-model";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { Sparkline } from "@/ui/sparkline";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { AddNodeDialog } from "./AddNodeDialog";
import { AgentUpdate } from "./AgentUpdate";
import { NodeStatus, RuntimeBadge, ThisServerChip } from "./NodeStatus";
import { capabilityLabel, heartbeatLabel, type NodeItem } from "./node-model";

const MAX_CHIPS = 3;

function Trend({
	values,
	format,
	label,
}: {
	values: number[];
	format: (v: number) => string;
	label: string;
}) {
	const last = values.at(-1);
	if (last === undefined) return <span className="text-faint">No data</span>;
	return (
		<span className="inline-flex items-center gap-2">
			<Sparkline data={values} width={72} height={24} ariaLabel={`${label} trend`} />
			<span className="num w-20 whitespace-nowrap text-right text-xs text-muted">
				{format(last)}
			</span>
		</span>
	);
}

function NodeRow({ node, range }: { node: NodeItem; range: { from: string; to: string } }) {
	const trpc = useTRPC();
	const reporting = node.status === "online";
	const series = useQuery({
		...trpc.metrics.node.series.queryOptions({
			nodeId: node.id,
			from: range.from,
			to: range.to,
			stepSec: 60,
		}),
		...SERIES_QUERY_OPTIONS,
		enabled: reporting,
	});
	const cpu = series.data ? present(series.data.cpuPercent) : [];
	const memory = series.data ? present(series.data.memoryBytes) : [];
	const chips = node.capabilities.slice(0, MAX_CHIPS);
	const more = node.capabilities.length - chips.length;

	return (
		<TableRow interactive className="relative">
			<TableCell>
				<Link
					to={`/nodes/${node.id}`}
					className="focus-ring flex min-w-0 flex-col rounded-xs after:absolute after:inset-0 after:content-['']"
				>
					<span className="flex min-w-0 items-center gap-2">
						<span className="truncate font-medium text-fg">{node.name}</span>
						{node.local ? <ThisServerChip /> : null}
					</span>
					<span className="num truncate text-xs text-faint">
						{node.hostname ?? "No hostname reported"}
					</span>
				</Link>
			</TableCell>
			<TableCell>
				<NodeStatus status={node.status} short />
				<AgentUpdate nodeId={node.id} />
			</TableCell>
			<TableCell>
				<RuntimeBadge runtime={node.runtime} />
			</TableCell>
			<TableCell className="text-muted">
				<time dateTime={node.lastSeenAt ?? undefined} title={node.lastSeenAt ?? undefined}>
					{heartbeatLabel(node.lastSeenAt, Date.now())}
				</time>
			</TableCell>
			<TableCell>
				{reporting ? (
					series.isPending ? (
						<Skeleton className="h-6 w-28" />
					) : (
						<Trend values={cpu} format={formatPercent} label="CPU" />
					)
				) : (
					<span className="text-faint">Offline</span>
				)}
			</TableCell>
			<TableCell>
				{reporting ? (
					series.isPending ? (
						<Skeleton className="h-6 w-28" />
					) : (
						<Trend values={memory} format={formatBytes} label="Memory" />
					)
				) : (
					<span className="text-faint">Offline</span>
				)}
			</TableCell>
			<TableCell numeric>{node.serviceCount}</TableCell>
			<TableCell>
				<span className="flex flex-wrap gap-1">
					{chips.map((c) => (
						<Badge key={c} size="sm">
							{capabilityLabel(c)}
						</Badge>
					))}
					{more > 0 ? (
						<Badge
							size="sm"
							mono
							title={node.capabilities.slice(MAX_CHIPS).map(capabilityLabel).join(", ")}
						>
							+{more}
						</Badge>
					) : null}
				</span>
			</TableCell>
		</TableRow>
	);
}

function NodesView() {
	const trpc = useTRPC();
	const can = useCan();
	const [params, setParams] = useSearchParams();
	// Deep link from the overview quick action.
	const [adding, setAdding] = useState(() => params.get("add") === "1");
	const range = useSeriesWindow("1h");
	const query = useInfiniteQuery({
		...trpc.node.list.infiniteQueryOptions(
			{ limit: 100 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
		refetchInterval: 10_000,
	});
	const nodes = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	const addButton = can("node:create") ? (
		<Button
			variant="tint"
			leadingIcon={<Plus className="size-4" />}
			onClick={() => setAdding(true)}
		>
			Add server
		</Button>
	) : null;

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader id="servers" level={1} actions={addButton} />
			{query.isPending ? (
				<div
					className="flex flex-col gap-1.5"
					role="status"
					aria-busy="true"
					aria-label="Loading servers"
				>
					{["a", "b", "c", "d"].map((k) => (
						<Skeleton key={k} className="h-11 w-full" />
					))}
				</div>
			) : query.isError ? (
				<ErrorState
					title="Could not load servers"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isRefetching}
				/>
			) : nodes.length === 0 ? (
				<EmptyState
					icon={HardDrives}
					tone="network"
					title="No servers or clusters connected"
					description="Enroll a Docker host or a Kubernetes cluster with a one-time join token. The agent connects out to this control plane over mutual TLS, so the node needs no open inbound ports."
					actions={addButton}
				/>
			) : (
				<div>
					<Table aria-label="Servers and clusters">
						<TableHeader>
							<TableRow>
								<TableHead>Name</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Runtime</TableHead>
								<TableHead>Heartbeat</TableHead>
								<TableHead>CPU, 1h</TableHead>
								<TableHead>Memory, 1h</TableHead>
								<TableHead numeric>Services</TableHead>
								<TableHead>Capabilities</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{nodes.map((n) => (
								<NodeRow key={n.id} node={n} range={range} />
							))}
						</TableBody>
					</Table>
					<LoadMore
						hasNextPage={query.hasNextPage}
						loading={query.isFetchingNextPage}
						onLoadMore={() => void query.fetchNextPage()}
						shown={nodes.length}
					/>
				</div>
			)}
			<AddNodeDialog
				open={adding}
				onOpenChange={(open) => {
					setAdding(open);
					if (!open && params.has("add")) setParams({}, { replace: true });
				}}
			/>
		</div>
	);
}

export function NodesPage() {
	return (
		<RequirePermission permission="node:read">
			<NodesView />
		</RequirePermission>
	);
}
