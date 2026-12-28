import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { supportsBackups } from "@/features/databases/database-model";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";

/** Every backup destination of the organization (drained: there are few). */
export function useDestinations() {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.backup.destination.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return {
		items,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
	};
}

/** Databases that can be backed up (every engine but Redis). */
export function useBackupDatabases() {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.database.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const items = useMemo(
		() =>
			(query.data?.pages.flatMap((p) => p.items) ?? []).filter((d) => supportsBackups(d.engine)),
		[query.data],
	);
	return {
		items,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
	};
}

/** Every service of the organization, for choosing the owner of a volume (drained: there are few). */
export function useBackupServices() {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return {
		items,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
	};
}

/** The volumes in the spec of one service, and whether it is stopped. Idle while no service is chosen. */
export function useServiceVolumes(serviceId: string) {
	const trpc = useTRPC();
	const query = useQuery({
		...trpc.service.get.queryOptions({ id: serviceId }),
		enabled: serviceId !== "",
	});
	return {
		volumes: query.data?.spec.volumes ?? [],
		stopped: query.data ? query.data.desiredState === "stopped" : null,
		isPending: serviceId !== "" && query.isPending,
		isError: query.isError,
	};
}
