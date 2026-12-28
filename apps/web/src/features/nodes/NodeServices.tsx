import { Stack } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link } from "react-router";
import { sourceLabel } from "@/features/services/format";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";

/**
 * Services placed on one node. `service.list` has no node filter, so the pages are drained and
 * filtered here; organizations with thousands of services would want a server-side filter.
 */
export function NodeServices({ nodeId }: { nodeId: string }) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const placed = useMemo(
		() => (query.data?.pages.flatMap((p) => p.items) ?? []).filter((s) => s.nodeId === nodeId),
		[query.data, nodeId],
	);
	const loading = query.isPending || query.hasNextPage;

	if (query.isError) {
		return (
			<ErrorState
				title="Could not load services"
				error={query.error}
				onRetry={() => void query.refetch()}
			/>
		);
	}
	if (loading) return <Skeleton className="h-24 w-full" />;
	if (placed.length === 0) {
		return (
			<EmptyState
				icon={Stack}
				variant="inline"
				title="No services on this node"
				description="Services choose their node in the configuration tab. Pick this one to run a workload here."
			/>
		);
	}
	return (
		<Table aria-label="Services on this node">
			<TableHeader>
				<TableRow>
					<TableHead>Service</TableHead>
					<TableHead>Project</TableHead>
					<TableHead>Source</TableHead>
					<TableHead>Desired state</TableHead>
					<TableHead numeric>Replicas</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{placed.map((s) => (
					<TableRow key={s.id}>
						<TableCell>
							<Link
								to={`/projects/${s.projectId}/services/${s.id}`}
								className="rounded-xs font-medium text-fg underline-offset-4 hover:underline focus-ring"
							>
								{s.name}
							</Link>
						</TableCell>
						<TableCell className="text-muted">
							{s.projectName} <span aria-hidden>/</span> {s.environmentName}
						</TableCell>
						<TableCell mono className="max-w-[20rem] truncate text-muted">
							{sourceLabel(s.source)}
						</TableCell>
						<TableCell>
							<span className="inline-flex items-center gap-2 capitalize">
								<StatusDot tone={s.desiredState === "running" ? "success" : "muted"} />
								{s.desiredState}
							</span>
						</TableCell>
						<TableCell numeric>{s.replicas}</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}
