import { RocketLaunch } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { DeploymentStatus } from "@wcws/shared";
import { type ReactNode, useMemo } from "react";
import { LoadMore } from "@/features/org/LoadMore";
import { useTRPC } from "@/lib/trpc";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { DeploymentsTable } from "./DeploymentsTable";
import { useDeploymentEvents } from "./use-deployment-events";

export interface DeploymentFilters {
	serviceId?: string;
	projectId?: string;
	environmentId?: string;
	status?: DeploymentStatus[];
}

function ListSkeleton() {
	return (
		<div
			className="flex flex-col gap-1.5"
			role="status"
			aria-busy="true"
			aria-label="Loading deployments"
		>
			{["a", "b", "c", "d", "e", "f"].map((k) => (
				<Skeleton key={k} className="h-9 w-full" />
			))}
		</div>
	);
}

/**
 * Cursor-paginated deployments with live refresh: any status transition in scope reloads the list.
 * Shared by the organization page and the service tab.
 */
export function DeploymentsList({
	filters,
	showService,
	filtered,
	emptyAction,
}: {
	filters: DeploymentFilters;
	showService: boolean;
	/** True when the user has narrowed the list, so an empty result says "no match" instead of "none yet". */
	filtered: boolean;
	emptyAction?: ReactNode;
}) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.deployment.list.infiniteQueryOptions(
			{ ...filters, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDeploymentEvents(filters.serviceId ? { serviceId: filters.serviceId } : {});
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);

	if (query.isPending) return <ListSkeleton />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load deployments"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isRefetching}
			/>
		);
	}
	if (items.length === 0) {
		return filtered ? (
			<EmptyState
				icon={RocketLaunch}
				tone="release"
				title="No deployments match these filters"
				description="Widen the filters or clear them to see every deployment."
			/>
		) : (
			<EmptyState
				icon={RocketLaunch}
				tone="release"
				title="No deployments yet"
				description="Every deploy shows up here with its build, scan and health check stages, and can be rolled back from its page."
				actions={emptyAction}
			/>
		);
	}
	return (
		<div>
			<DeploymentsTable items={items} showService={showService} />
			<LoadMore
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
				shown={items.length}
			/>
		</div>
	);
}
