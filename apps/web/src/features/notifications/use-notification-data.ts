import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useCan } from "@/features/org/use-me";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";
import type { ChannelDto, RuleDto } from "./notification-model";

/** Whether the org policy lets channels target loopback and LAN addresses; undefined while unknown or unreadable. */
export function useAllowPrivateNotificationTargets(): boolean | undefined {
	const trpc = useTRPC();
	const can = useCan();
	const policy = useQuery(
		trpc.settings.get.queryOptions(undefined, { enabled: can("settings:read") }),
	);
	return policy.data?.allowPrivateNotificationTargets;
}

export interface ChannelsState {
	items: ChannelDto[];
	isPending: boolean;
	isError: boolean;
	error: unknown;
	isFetching: boolean;
	refetch: () => unknown;
}

/** Every channel of the organization (drained: there are few). */
export function useChannels(): ChannelsState {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.notification.channel.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const items = useMemo<ChannelDto[]>(
		() => query.data?.pages.flatMap((p) => p.items) ?? [],
		[query.data],
	);
	return {
		items,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		isFetching: query.isFetching,
		refetch: query.refetch,
	};
}

/** Every rule of the organization, grouped by the channel it belongs to. */
export function useRulesByChannel() {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.notification.rule.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const byChannel = useMemo(() => {
		const map = new Map<string, RuleDto[]>();
		for (const rule of query.data?.pages.flatMap((p) => p.items) ?? []) {
			const list = map.get(rule.channelId);
			if (list) list.push(rule);
			else map.set(rule.channelId, [rule]);
		}
		return map;
	}, [query.data]);
	return {
		byChannel,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
	};
}

export interface ScopeOption {
	id: string;
	label: string;
	hint?: string;
}

/** Projects and services a rule can be limited to. Each list stays empty when the caller may not read it. */
export function useScopeOptions() {
	const trpc = useTRPC();
	const can = useCan();
	const canProjects = can("project:read");
	const canServices = can("service:read");
	const projects = useInfiniteQuery(
		trpc.project.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: canProjects },
		),
	);
	useDrainPages(projects);
	const services = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: canServices },
		),
	);
	useDrainPages(services);
	const projectOptions = useMemo<ScopeOption[]>(
		() =>
			(projects.data?.pages.flatMap((p) => p.items) ?? []).map((p) => ({
				id: p.id,
				label: p.name,
			})),
		[projects.data],
	);
	const serviceOptions = useMemo<ScopeOption[]>(
		() =>
			(services.data?.pages.flatMap((s) => s.items) ?? []).map((s) => ({
				id: s.id,
				label: s.name,
				hint: `${s.projectName} / ${s.environmentName}`,
			})),
		[services.data],
	);
	return {
		projects: projectOptions,
		services: serviceOptions,
		canProjects,
		canServices,
		loading:
			(canProjects && (projects.isPending || projects.hasNextPage)) ||
			(canServices && (services.isPending || services.hasNextPage)),
		failed: projects.isError || services.isError,
	};
}
