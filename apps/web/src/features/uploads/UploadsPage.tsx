import { Package, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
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
import { deleteGuard } from "./upload-model";

interface Row {
	id: string;
	filename: string | null;
	size: number;
	format: string;
	entries: number;
	createdAt: string;
	usedBy: readonly { serviceId: string; serviceName: string }[];
	inUse: boolean;
}

function UploadsList() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [deleting, setDeleting] = useState<Row | null>(null);

	const query = useInfiniteQuery(
		trpc.upload.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const remove = useMutation(trpc.upload.delete.mutationOptions());

	if (query.isPending) return <TableSkeleton rows={3} columns={6} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load uploads"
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
				icon={Package}
				tone="backups"
				title="No uploaded archives"
				description="Archives appear here when you create a service with the Upload source. One that no service uses is removed after a day."
			/>
		);
	}

	const canDelete = can("service:update");
	return (
		<>
			<Table aria-label="Uploaded archives">
				<TableHeader>
					<TableRow>
						<TableHead>Archive</TableHead>
						<TableHead numeric>Size</TableHead>
						<TableHead numeric>Entries</TableHead>
						<TableHead>Uploaded</TableHead>
						<TableHead>In use</TableHead>
						{canDelete ? (
							<TableHead className="w-14">
								<span className="sr-only">Actions</span>
							</TableHead>
						) : null}
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((u) => {
						const guard = deleteGuard(u);
						return (
							<TableRow key={u.id}>
								<TableCell className="max-w-[20rem]">
									<p className="num truncate font-medium text-fg" title={u.filename ?? u.id}>
										{u.filename ?? u.id}
									</p>
									<p className="num mt-0.5 text-xs text-faint">{u.format}</p>
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{formatBytes(u.size)}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{u.entries}
								</TableCell>
								<TableCell mono className="text-muted">
									{formatDateTime(u.createdAt)}
								</TableCell>
								<TableCell>
									{u.inUse ? (
										<span className="flex flex-wrap gap-1">
											{u.usedBy.length === 0 ? (
												<Badge size="sm" tone="accent">
													building
												</Badge>
											) : (
												u.usedBy.map((s) => (
													<Badge key={s.serviceId} size="sm" mono>
														{s.serviceName}
													</Badge>
												))
											)}
										</span>
									) : (
										<span className="text-xs text-faint">Not used</span>
									)}
								</TableCell>
								{canDelete ? (
									<TableCell>
										<div className="flex justify-end">
											<IconButton
												label={guard ?? `Delete ${u.filename ?? u.id}`}
												icon={<Trash />}
												size="sm"
												disabled={guard !== null}
												onClick={() => setDeleting(u)}
											/>
										</div>
									</TableCell>
								) : null}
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
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title="Delete this archive?"
				description={
					<>
						<span className="num text-fg">{deleting?.filename ?? deleting?.id}</span> and its stored
						file are removed. This cannot be undone.
					</>
				}
				confirmLabel="Delete archive"
				onConfirm={async () => {
					if (!deleting) return;
					await remove.mutateAsync({ id: deleting.id });
					void queryClient.invalidateQueries(trpc.upload.pathFilter());
					toast.success("Archive deleted");
				}}
			/>
		</>
	);
}

export function UploadsPage() {
	return (
		<RequirePermission permission="service:read">
			<SectionHeader
				title="Uploaded archives"
				section="uploads"
				description="Zip and tar.gz sources of services built from an upload. An archive that a service still builds from cannot be deleted."
			/>
			<UploadsList />
		</RequirePermission>
	);
}
