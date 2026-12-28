import { ArrowSquareOut, Browser, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { StatusPageEditor } from "./StatusPageEditor";
import { pageComponentCount, publicUrl, type StatusPageDto } from "./uptime-model";

/** Publishing or hiding a page: its own permission, its own call. */
function usePublish() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	return useMutation(
		trpc.uptime.statusPage.setPublished.mutationOptions({
			onSuccess: (_data, vars) => {
				void queryClient.invalidateQueries(trpc.uptime.statusPage.pathFilter());
				toast.success(vars.published ? "Status page published" : "Status page hidden");
			},
			onError: (e) =>
				toast.error("Could not change the page", { description: apiError(e).message }),
		}),
	);
}

export function StatusPagesPanel() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const publish = usePublish();
	const [editor, setEditor] = useState<StatusPageDto | "new" | null>(null);
	const [deleting, setDeleting] = useState<StatusPageDto | null>(null);
	const query = useInfiniteQuery(
		trpc.uptime.statusPage.list.infiniteQueryOptions(
			{ limit: 25 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const remove = useMutation(
		trpc.uptime.statusPage.delete.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.uptime.statusPage.pathFilter()),
		}),
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];
	const origin = window.location.origin;

	return (
		<div className="flex flex-col gap-4">
			{can("statusPage:create") ? (
				<div className="flex justify-end">
					<Button variant="tint" leadingIcon={<Plus />} onClick={() => setEditor("new")}>
						New status page
					</Button>
				</div>
			) : null}
			{query.isPending ? (
				<Skeleton className="h-32 w-full" />
			) : query.isError ? (
				<ErrorState
					title="Could not load status pages"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : items.length === 0 ? (
				<EmptyState
					icon={Browser}
					tone="uptime"
					title="No status pages yet"
					description="A status page shows your customers how your services are doing, without a sign-in. Pages start private; publishing is a separate step."
				/>
			) : (
				<ul className="flex flex-col gap-3">
					{items.map((p) => {
						const url = publicUrl(origin, p.slug);
						return (
							<li
								key={p.id}
								className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-surface-1 px-5 py-4"
							>
								<div className="min-w-0">
									<div className="flex flex-wrap items-center gap-2">
										<h3 className="text-[14px] font-medium text-fg">{p.title}</h3>
										<Badge tone={p.published ? "success" : "neutral"} size="sm">
											{p.published ? "Public" : "Private"}
										</Badge>
									</div>
									<p className="num mt-1 truncate text-xs text-muted">{url}</p>
									<p className="mt-0.5 text-xs text-faint">
										{pageComponentCount(p)} components in {p.groups.length}{" "}
										{p.groups.length === 1 ? "group" : "groups"}
									</p>
								</div>
								<div className="flex items-center gap-2">
									<Switch
										aria-label={`${p.published ? "Hide" : "Publish"} ${p.title}`}
										checked={p.published}
										disabled={
											!can("statusPage:publish") ||
											(publish.isPending && publish.variables?.id === p.id)
										}
										onCheckedChange={(published) => publish.mutate({ id: p.id, published })}
									/>
									<CopyButton value={url} label="Copy link" />
									{p.published ? (
										<IconButton
											label={`Open ${p.title}`}
											icon={<ArrowSquareOut />}
											size="sm"
											onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
										/>
									) : null}
									{can("statusPage:update") ? (
										<IconButton
											label={`Edit ${p.title}`}
											icon={<PencilSimple />}
											size="sm"
											onClick={() => setEditor(p)}
										/>
									) : null}
									{can("statusPage:delete") ? (
										<IconButton
											label={`Delete ${p.title}`}
											icon={<Trash />}
											size="sm"
											onClick={() => setDeleting(p)}
										/>
									) : null}
								</div>
							</li>
						);
					})}
				</ul>
			)}
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			{editor !== null ? (
				<StatusPageEditor
					open
					onOpenChange={(o) => !o && setEditor(null)}
					{...(editor === "new" ? {} : { page: editor })}
				/>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.title ?? "status page"}?`}
				description="The address stops working immediately. Visitors get a not-found page."
				confirmLabel="Delete page"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</div>
	);
}
