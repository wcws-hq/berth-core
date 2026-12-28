import {
	CheckCircle,
	PencilSimple,
	Plus,
	ShippingContainer,
	Trash,
	XCircle,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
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
import { ConfirmAction } from "./ConfirmAction";
import { RegistryDialog, type RegistryRow } from "./RegistryDialog";
import { SectionHeader } from "./SectionHeader";

type TestOutcome = { ok: boolean; message: string };

function RegistriesList({
	onEdit,
	onCreate,
}: {
	onEdit: (row: RegistryRow) => void;
	onCreate: () => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [outcomes, setOutcomes] = useState<Record<string, TestOutcome | "pending">>({});
	const [deleting, setDeleting] = useState<RegistryRow | null>(null);

	const query = useInfiniteQuery(
		trpc.registry.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const test = useMutation(trpc.registry.test.mutationOptions());
	const remove = useMutation(
		trpc.registry.delete.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.registry.pathFilter());
				toast.success("Registry deleted");
			},
		}),
	);

	async function runTest(row: RegistryRow) {
		setOutcomes((o) => ({ ...o, [row.id]: "pending" }));
		try {
			const result = await test.mutateAsync({ id: row.id });
			setOutcomes((o) => ({ ...o, [row.id]: { ok: result.ok, message: result.message } }));
		} catch (e) {
			setOutcomes((o) => ({ ...o, [row.id]: { ok: false, message: apiError(e).message } }));
		}
	}

	if (query.isPending) return <TableSkeleton rows={3} columns={5} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load registries"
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
				icon={ShippingContainer}
				tone="release"
				title="No registries yet"
				description="Add a registry such as ghcr.io or your own at registry.internal:5000 so services can pull private images and builds can push to it."
				actions={
					can("registry:create") ? (
						<Button variant="tint" leadingIcon={<Plus className="size-4" />} onClick={onCreate}>
							Add registry
						</Button>
					) : null
				}
			/>
		);
	}

	return (
		<>
			<Table aria-label="Registries">
				<TableHeader>
					<TableRow>
						<TableHead>Name</TableHead>
						<TableHead>Host</TableHead>
						<TableHead>Username</TableHead>
						<TableHead>Connection</TableHead>
						<TableHead>Added</TableHead>
						<TableHead className="w-28">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((r) => {
						const outcome = outcomes[r.id];
						return (
							<TableRow key={r.id}>
								<TableCell className="font-medium">{r.name}</TableCell>
								<TableCell mono className="text-muted">
									{r.host}
								</TableCell>
								<TableCell mono className="text-muted">
									{r.username}
								</TableCell>
								<TableCell>
									{outcome === "pending" ? (
										<span className="text-xs text-faint">Testing...</span>
									) : outcome ? (
										<span
											title={outcome.message}
											className={`inline-flex max-w-[16rem] items-center gap-1.5 text-xs ${outcome.ok ? "text-success" : "text-danger"}`}
										>
											{outcome.ok ? (
												<CheckCircle aria-hidden weight="fill" className="size-3.5 shrink-0" />
											) : (
												<XCircle aria-hidden weight="fill" className="size-3.5 shrink-0" />
											)}
											<span className="truncate">{outcome.message}</span>
										</span>
									) : (
										<Badge size="sm">Not tested</Badge>
									)}
								</TableCell>
								<TableCell mono className="text-muted">
									{formatDateTime(r.createdAt)}
								</TableCell>
								<TableCell>
									<div className="flex items-center justify-end gap-0.5">
										{can("registry:update") ? (
											<>
												<Button
													size="sm"
													variant="ghost"
													disabled={outcome === "pending"}
													onClick={() => void runTest(r)}
												>
													Test
												</Button>
												<IconButton
													label={`Edit ${r.name}`}
													icon={<PencilSimple />}
													size="sm"
													onClick={() => onEdit(r)}
												/>
											</>
										) : null}
										{can("registry:delete") ? (
											<IconButton
												label={`Delete ${r.name}`}
												icon={<Trash />}
												size="sm"
												onClick={() => setDeleting(r)}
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
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "registry"}?`}
				description="Its stored credentials are removed. A registry that a service still pulls from cannot be deleted; the services using it are listed if you try."
				confirmLabel="Delete registry"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</>
	);
}

function RegistriesContent() {
	const can = useCan();
	const [dialog, setDialog] = useState<{ registry?: RegistryRow } | null>(null);
	return (
		<>
			<SectionHeader
				title="Registries"
				section="registries"
				description="Private image registries. Services pick one as their image source, and git builds push to the build registry from Policy."
				actions={
					can("registry:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setDialog({})}
						>
							Add registry
						</Button>
					) : null
				}
			/>
			<RegistriesList
				onCreate={() => setDialog({})}
				onEdit={(registry) => setDialog({ registry })}
			/>
			{dialog ? (
				<RegistryDialog
					open
					onOpenChange={(o) => !o && setDialog(null)}
					{...(dialog.registry ? { registry: dialog.registry } : {})}
				/>
			) : null}
		</>
	);
}

export function RegistriesPage() {
	return (
		<RequirePermission permission="registry:read">
			<RegistriesContent />
		</RequirePermission>
	);
}
