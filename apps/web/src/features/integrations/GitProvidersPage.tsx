import { GitBranch, Plus, Trash, WebhooksLogo } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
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
import { GitProviderDialog } from "./GitProviderDialog";
import { type GitProviderRow, GitProviderSheet, type GitSheetTab } from "./GitProviderSheet";
import { GIT_KIND_INFO } from "./git-model";
import { githubAppNotice } from "./github-app-model";
import { SectionHeader } from "./SectionHeader";

function ProvidersList({
	onCreate,
	onOpen,
}: {
	onCreate: () => void;
	onOpen: (provider: GitProviderRow, tab: GitSheetTab) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [deleting, setDeleting] = useState<GitProviderRow | null>(null);
	const query = useInfiniteQuery(
		trpc.gitProvider.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const remove = useMutation(
		trpc.gitProvider.delete.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.gitProvider.pathFilter());
				toast.success("Git provider deleted");
			},
		}),
	);

	if (query.isPending) return <TableSkeleton rows={3} columns={5} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load Git providers"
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
				icon={GitBranch}
				tone="terminal"
				title="No Git providers yet"
				description="Connect GitHub, GitLab, Gitea, Bitbucket or any https Git server to build services from private repositories and deploy on push."
				actions={
					can("gitProvider:create") ? (
						<Button variant="tint" leadingIcon={<Plus className="size-4" />} onClick={onCreate}>
							Connect provider
						</Button>
					) : null
				}
			/>
		);
	}

	return (
		<>
			<Table aria-label="Git providers">
				<TableHeader>
					<TableRow>
						<TableHead>Name</TableHead>
						<TableHead>Provider</TableHead>
						<TableHead>Server</TableHead>
						<TableHead>Added</TableHead>
						<TableHead className="w-24">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((p) => (
						<TableRow key={p.id}>
							<TableCell className="font-medium">
								<button
									type="button"
									className="rounded text-left hover:text-accent focus-ring"
									onClick={() => onOpen(p, "repositories")}
								>
									{p.name}
								</button>
							</TableCell>
							<TableCell>
								<div className="flex items-center gap-1.5">
									<Badge>{GIT_KIND_INFO[p.kind].label}</Badge>
									{p.authMode === "app" ? <Badge tone="accent">App</Badge> : null}
								</div>
							</TableCell>
							<TableCell mono className="text-muted">
								{p.baseUrl ?? "hosted"}
								{p.username ? <span className="text-faint"> as {p.username}</span> : null}
							</TableCell>
							<TableCell mono className="text-muted">
								{formatDateTime(p.createdAt)}
							</TableCell>
							<TableCell>
								<div className="flex items-center justify-end gap-0.5">
									<IconButton
										label={`Webhook and repositories of ${p.name}`}
										icon={<WebhooksLogo />}
										size="sm"
										onClick={() => onOpen(p, "webhook")}
									/>
									{can("gitProvider:delete") ? (
										<IconButton
											label={`Delete ${p.name}`}
											icon={<Trash />}
											size="sm"
											onClick={() => setDeleting(p)}
										/>
									) : null}
								</div>
							</TableCell>
						</TableRow>
					))}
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
				title={`Delete ${deleting?.name ?? "provider"}?`}
				description={
					deleting?.authMode === "app"
						? "Berth stops using this installation and deliveries from it are rejected. The GitHub App itself is not deleted and stays installed on GitHub; remove it in your GitHub settings if you no longer want it. A provider that a service still clones from cannot be deleted; the services using it are listed if you try."
						: "The stored token and webhook secret are removed, and deliveries from this provider are rejected. A provider that a service still clones from cannot be deleted; the services using it are listed if you try."
				}
				confirmLabel="Delete provider"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</>
	);
}

function GitProvidersContent() {
	const can = useCan();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);
	const [open, setOpen] = useState<{ provider: GitProviderRow; tab: GitSheetTab } | null>(null);
	const [params, setParams] = useSearchParams();

	// The GitHub App flow ends with a redirect to this page carrying the result in the address.
	useEffect(() => {
		const notice = githubAppNotice(params);
		if (!notice) return;
		const options = notice.description ? { description: notice.description } : undefined;
		if (notice.tone === "success") toast.success(notice.title, options);
		else if (notice.tone === "info") toast.info(notice.title, options);
		else toast.error(notice.title, options);
		const next = new URLSearchParams(params);
		for (const key of ["githubApp", "reason", "provider"]) next.delete(key);
		setParams(next, { replace: true });
		void queryClient.invalidateQueries(trpc.gitProvider.pathFilter());
	}, [params, setParams, queryClient, trpc]);

	async function openCreated(id: string) {
		const page = await queryClient.fetchQuery(trpc.gitProvider.list.queryOptions({ limit: 200 }));
		const row = page.items.find((p) => p.id === id);
		if (row) setOpen({ provider: row, tab: "webhook" });
	}

	return (
		<>
			<SectionHeader
				title="Git providers"
				section="gitProviders"
				description="GitHub Apps and tokens for cloning private repositories, browsing repositories and branches, and receiving webhook deliveries."
				actions={
					can("gitProvider:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setCreating(true)}
						>
							Connect provider
						</Button>
					) : null
				}
			/>
			<ProvidersList
				onCreate={() => setCreating(true)}
				onOpen={(provider, tab) => setOpen({ provider, tab })}
			/>
			<GitProviderDialog
				open={creating}
				onOpenChange={setCreating}
				onCreated={(id) => void openCreated(id)}
			/>
			{open ? (
				<GitProviderSheet
					provider={open.provider}
					tab={open.tab}
					onTabChange={(tab) => setOpen({ ...open, tab })}
					onClose={() => setOpen(null)}
				/>
			) : null}
		</>
	);
}

export function GitProvidersPage() {
	return (
		<RequirePermission permission="gitProvider:read">
			<GitProvidersContent />
		</RequirePermission>
	);
}
