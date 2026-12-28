import { GitBranch, Lock, MagnifyingGlass, ShieldCheck } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { LoadMore } from "@/features/org/LoadMore";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";

const ROW_BUTTON =
	"flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-white/[0.04] focus-ring";

export interface ListedRepository {
	fullName: string;
	cloneUrl: string;
	defaultBranch: string | null;
	private: boolean;
}

export function ListSkeleton() {
	return (
		<div className="flex flex-col gap-2">
			{["a", "b", "c", "d", "e", "f"].map((k) => (
				<Skeleton key={k} className="h-10 w-full" />
			))}
		</div>
	);
}

/** Repositories a provider may see: filter box, rows as buttons, and a visible "Load more". */
export function RepositoryList({
	providerId,
	emptyDescription,
	onSelect,
}: {
	providerId: string;
	emptyDescription: string;
	onSelect: (repository: ListedRepository) => void;
}) {
	const trpc = useTRPC();
	const [filter, setFilter] = useState("");
	const query = useInfiniteQuery(
		trpc.gitProvider.repositories.infiniteQueryOptions(
			{ id: providerId, limit: 30 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const all = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	const shown = useMemo(() => {
		const needle = filter.trim().toLowerCase();
		return needle === "" ? all : all.filter((r) => r.fullName.toLowerCase().includes(needle));
	}, [all, filter]);

	if (query.isPending) return <ListSkeleton />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not list repositories"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	if (all.length === 0) {
		return (
			<EmptyState
				variant="inline"
				icon={GitBranch}
				title="No repositories visible"
				description={emptyDescription}
			/>
		);
	}
	return (
		<div className="flex flex-col gap-3">
			<Input
				aria-label="Filter loaded repositories"
				placeholder="Filter loaded repositories"
				leading={<MagnifyingGlass aria-hidden className="size-4" />}
				value={filter}
				onChange={(e) => setFilter(e.target.value)}
			/>
			<ul className="divide-y divide-line-faint rounded-lg border">
				{shown.map((r) => (
					<li key={r.fullName}>
						<button type="button" onClick={() => onSelect(r)} className={ROW_BUTTON}>
							<span className="num min-w-0 truncate text-[13px] text-fg">{r.fullName}</span>
							<span className="flex shrink-0 items-center gap-2">
								{r.private ? (
									<Badge size="sm">
										<Lock aria-hidden className="size-3" />
										Private
									</Badge>
								) : null}
								{r.defaultBranch ? (
									<span className="num text-xs text-faint">{r.defaultBranch}</span>
								) : null}
							</span>
						</button>
					</li>
				))}
				{shown.length === 0 ? (
					<li className="px-3 py-6 text-center text-[13px] text-muted">
						No loaded repository matches. Load more to search further.
					</li>
				) : null}
			</ul>
			<LoadMore
				shown={all.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
		</div>
	);
}

/** Branches of one repository. Rows are buttons when `onSelect` is given, plain rows otherwise. */
export function BranchItems({
	providerId,
	repository,
	onSelect,
}: {
	providerId: string;
	repository: string;
	onSelect?: (branch: string) => void;
}) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.gitProvider.branches.infiniteQueryOptions(
			{ id: providerId, repository, limit: 30 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];
	return (
		<div className="flex flex-col gap-3">
			{query.isPending ? (
				<ListSkeleton />
			) : query.isError ? (
				<ErrorState
					title="Could not list branches"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : items.length === 0 ? (
				<EmptyState variant="inline" icon={GitBranch} title="No branches" />
			) : (
				<ul className="divide-y divide-line-faint rounded-lg border">
					{items.map((b) => {
						const content = (
							<>
								<span className="num inline-flex min-w-0 items-center gap-2 text-[13px] text-fg">
									<GitBranch aria-hidden className="size-4 shrink-0 text-faint" />
									<span className="truncate">{b.name}</span>
								</span>
								{b.protected ? (
									<Badge size="sm" tone="info">
										<ShieldCheck aria-hidden className="size-3" />
										Protected
									</Badge>
								) : null}
							</>
						);
						return (
							<li key={b.name}>
								{onSelect ? (
									<button type="button" onClick={() => onSelect(b.name)} className={ROW_BUTTON}>
										{content}
									</button>
								) : (
									<div className="flex items-center justify-between gap-3 px-3 py-2.5">
										{content}
									</div>
								)}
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
		</div>
	);
}
