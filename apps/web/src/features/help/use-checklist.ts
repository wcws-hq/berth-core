import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useCan, useMe } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import {
	buildChecklist,
	type ChecklistFacts,
	type ChecklistItem,
	type ChecklistProgress,
	checklistProgress,
	readDismissed,
	writeDismissed,
} from "./checklist-model";

const LIST_LIMIT = 200;

export interface ChecklistState {
	items: ChecklistItem[];
	progress: ChecklistProgress;
	/** True until every query the caller may run has answered. */
	loading: boolean;
}

/** The getting started steps, derived from what exists in the organization right now. */
export function useChecklist(): ChecklistState {
	const trpc = useTRPC();
	const can = useCan();
	const enabled = can.loaded;
	const overview = useQuery({
		...trpc.metrics.overview.queryOptions(),
		enabled: enabled && can("service:read"),
	});
	const projects = useQuery({
		...trpc.project.list.queryOptions({ limit: 100 }),
		enabled: enabled && can("project:read"),
	});
	const services = useQuery({
		...trpc.service.list.queryOptions({ limit: LIST_LIMIT, kind: "app" }),
		enabled: enabled && can("service:read"),
	});
	const destinations = useQuery({
		...trpc.backup.destination.list.queryOptions({ limit: 1 }),
		enabled: enabled && can("backup:read"),
	});
	const channels = useQuery({
		...trpc.notification.channel.list.queryOptions({ limit: 1 }),
		enabled: enabled && can("notification:read"),
	});

	const queries = [overview, projects, services, destinations, channels];
	const loading = !enabled || queries.some((q) => q.isPending && q.fetchStatus !== "idle");

	const o = overview.data;
	const p = projects.data;
	const s = services.data;
	const d = destinations.data;
	const c = channels.data;
	const items = useMemo(() => {
		const withDomain = s?.items.filter((svc) => svc.domains.length > 0) ?? [];
		const target = s?.items.find((svc) => svc.domains.length === 0);
		const facts: ChecklistFacts = {
			serversOnline: o?.nodes.online,
			serversTotal: o?.nodes.total,
			projects: p?.items.length,
			firstProjectId: p ? (p.items[0]?.id ?? null) : undefined,
			services: o?.services.total,
			servicesRunning: o?.services.running,
			servicesWithDomain: s ? withDomain.length : undefined,
			domainTarget: target ? { projectId: target.projectId, serviceId: target.id } : null,
			backupDestinations: d?.items.length,
			notificationChannels: c?.items.length,
		};
		return buildChecklist(facts);
	}, [o, p, s, d, c]);

	return { items, progress: checklistProgress(items), loading };
}

/** Whether this user dismissed the checklist. Kept in local storage per user. */
export function useChecklistDismissal() {
	const userId = useMe().data?.user?.id;
	const [dismissed, setDismissed] = useState(() => readDismissed(window.localStorage, userId));
	useEffect(() => setDismissed(readDismissed(window.localStorage, userId)), [userId]);
	const set = useCallback(
		(next: boolean) => {
			writeDismissed(window.localStorage, userId, next);
			setDismissed(next);
		},
		[userId],
	);
	return {
		dismissed,
		dismiss: useCallback(() => set(true), [set]),
		restore: useCallback(() => set(false), [set]),
	};
}
