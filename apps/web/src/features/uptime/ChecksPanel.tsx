import { Lightning, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Sparkline } from "@/ui/sparkline";
import { Switch } from "@/ui/switch";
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
import { CheckDialog } from "./CheckDialog";
import { ToneBadge, UptimeBar } from "./UptimeBar";
import {
	CHECK_TYPE_LABEL,
	type CheckDto,
	checkStateView,
	checkTarget,
	formatLatency,
	formatUptime,
	lastResultText,
	sparkPoints,
	testOutcome,
} from "./uptime-model";

/** How often the list refreshes while it is open: checks run every 30 s at the fastest. */
const REFRESH_MS = 30_000;

export function ChecksTable({ serviceId, onAdd }: { serviceId?: string; onAdd: () => void }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [editing, setEditing] = useState<CheckDto | null>(null);
	const [deleting, setDeleting] = useState<CheckDto | null>(null);
	const query = useInfiniteQuery(
		trpc.uptime.check.list.infiniteQueryOptions(
			{ limit: 50, ...(serviceId ? { serviceId } : {}) },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, refetchInterval: REFRESH_MS },
		),
	);
	const open = useQuery({
		...trpc.uptime.incident.list.queryOptions({ state: "open", limit: 100 }),
		refetchInterval: REFRESH_MS,
	});
	const refresh = () => void queryClient.invalidateQueries(trpc.uptime.pathFilter());
	const toggle = useMutation(
		trpc.uptime.check.update.mutationOptions({
			onSuccess: refresh,
			onError: (e) =>
				toast.error("Could not change the check", { description: apiError(e).message }),
		}),
	);
	const test = useMutation(
		trpc.uptime.check.test.mutationOptions({
			onSuccess: (answer) => {
				const result = testOutcome(answer);
				if (result.kind === "unavailable")
					toast.error("Test could not run", { description: result.reason });
				else if (result.kind === "ok")
					toast.success("Check answered", { description: result.text });
				else toast.error("Check failed", { description: result.text });
			},
			onError: (e) => toast.error("Test could not run", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(trpc.uptime.check.delete.mutationOptions({ onSuccess: refresh }));

	if (query.isPending) return <TableSkeleton rows={4} columns={6} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load checks"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const items = query.data.pages.flatMap((p) => p.items);
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Lightning}
				tone="uptime"
				title="No checks yet"
				description="A check probes a web address, a TCP port or a certificate on a timer and tells you when it stops answering."
				actions={
					can("uptime:create") ? (
						<Button variant="tint" leadingIcon={<Plus />} onClick={onAdd}>
							New check
						</Button>
					) : undefined
				}
			/>
		);
	}
	const openByCheck = new Map<string, number>();
	for (const incident of open.data?.items ?? []) {
		for (const c of incident.checks) openByCheck.set(c.id, (openByCheck.get(c.id) ?? 0) + 1);
	}
	const canUpdate = can("uptime:update");

	return (
		<>
			<Table aria-label="Uptime checks">
				<TableHeader>
					<TableRow>
						<TableHead>Check</TableHead>
						<TableHead>State</TableHead>
						<TableHead className="max-lg:hidden">Latency</TableHead>
						<TableHead className="max-md:hidden">90 days</TableHead>
						<TableHead className="max-xl:hidden">Last result</TableHead>
						<TableHead>Enabled</TableHead>
						<TableHead className="w-24">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((c) => {
						const state = checkStateView(c);
						const incidents = openByCheck.get(c.id) ?? 0;
						return (
							<TableRow key={c.id}>
								<TableCell className="max-w-[16rem]">
									<span className="block truncate font-medium text-fg">{c.name}</span>
									<span className="block truncate text-xs text-faint">
										{CHECK_TYPE_LABEL[c.type]} · {checkTarget(c)}
									</span>
									{incidents > 0 ? (
										<Badge tone="danger" size="sm" className="mt-1">
											{incidents} open {incidents === 1 ? "incident" : "incidents"}
										</Badge>
									) : null}
								</TableCell>
								<TableCell>
									<ToneBadge tone={state.tone} live={state.tone === "danger"}>
										{state.label}
									</ToneBadge>
									{state.detail ? (
										<span className="block text-xs text-faint">{state.detail}</span>
									) : null}
								</TableCell>
								<TableCell className="max-lg:hidden">
									<div className="flex items-center gap-2">
										<Sparkline
											data={sparkPoints(c.samples)}
											tone={c.displayState === "down" ? "danger" : "accent"}
											width={72}
											height={24}
											ariaLabel={`Latency trend of ${c.name}`}
										/>
										<span className="num whitespace-nowrap text-xs text-muted">
											{c.lastError ? "-" : formatLatency(c.lastLatencyMs)}
										</span>
									</div>
								</TableCell>
								<TableCell className="w-56 max-md:hidden">
									<UptimeBar packed={c.bar} className="h-5" />
									<span className="num mt-1 block text-xs text-muted">
										{formatUptime(c.uptime.d90)}
									</span>
								</TableCell>
								<TableCell className="max-w-[14rem] max-xl:hidden">
									<span className="block truncate text-[13px] text-fg">{lastResultText(c)}</span>
									{c.lastCheckedAt ? (
										<span className="text-xs text-faint">{relativeTime(c.lastCheckedAt)}</span>
									) : null}
								</TableCell>
								<TableCell>
									<Switch
										aria-label={`${c.enabled ? "Pause" : "Resume"} ${c.name}`}
										checked={c.enabled}
										disabled={!canUpdate || (toggle.isPending && toggle.variables?.id === c.id)}
										onCheckedChange={(enabled) => toggle.mutate({ id: c.id, enabled })}
									/>
								</TableCell>
								<TableCell>
									<div className="flex items-center justify-end gap-0.5">
										{can("uptime:test") ? (
											<IconButton
												label={`Test ${c.name} now`}
												icon={<Lightning />}
												size="sm"
												disabled={test.isPending}
												onClick={() => test.mutate({ id: c.id })}
											/>
										) : null}
										{canUpdate ? (
											<IconButton
												label={`Edit ${c.name}`}
												icon={<PencilSimple />}
												size="sm"
												onClick={() => setEditing(c)}
											/>
										) : null}
										{can("uptime:delete") ? (
											<IconButton
												label={`Delete ${c.name}`}
												icon={<Trash />}
												size="sm"
												onClick={() => setDeleting(c)}
											/>
										) : null}
									</div>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			{editing ? (
				<CheckDialog open onOpenChange={(o) => !o && setEditing(null)} check={editing} />
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "check"}?`}
				description="Its history is removed and it disappears from every status page it is on."
				confirmLabel="Delete check"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</>
	);
}
