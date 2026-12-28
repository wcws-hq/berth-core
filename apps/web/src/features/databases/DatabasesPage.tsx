import { Database, MagnifyingGlass, Plus } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { RunStatusDot } from "@/features/backups/RunStatusDot";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { relativeTime } from "@/features/services/format";
import { ScanFixBadge } from "@/features/services/image-scan";
import { ImageUpdateBadge } from "@/features/services/image-update";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { StatusDot } from "@/ui/status-dot";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { CreateDatabaseDialog } from "./CreateDatabaseDialog";
import {
	ENGINE_LABEL,
	formatVolume,
	STATUS_LABEL,
	STATUS_TONE,
	supportsBackups,
} from "./database-model";

function DatabasesList({ onCreate }: { onCreate: () => void }) {
	const trpc = useTRPC();
	const navigate = useNavigate();
	const can = useCan();
	const [search, setSearch] = useState("");

	const query = useInfiniteQuery(
		trpc.database.list.infiniteQueryOptions(
			{ limit: 50 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				refetchInterval: (q) =>
					q.state.data?.pages.some((p) =>
						p.items.some((d) => d.status === "deploying" || d.lastBackup?.status === "running"),
					)
						? 4000
						: false,
			},
		),
	);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	const shown = useMemo(() => {
		const needle = search.trim().toLowerCase();
		if (needle === "") return items;
		return items.filter((d) =>
			[d.name, d.engine, ENGINE_LABEL[d.engine], d.projectName, d.environmentName].some((x) =>
				x.toLowerCase().includes(needle),
			),
		);
	}, [items, search]);

	const create = can("service:create") ? (
		<Button
			variant="tint"
			leadingIcon={<Plus className="size-4" weight="bold" />}
			onClick={onCreate}
		>
			New database
		</Button>
	) : null;

	if (query.isPending) return <TableSkeleton rows={4} columns={6} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load databases"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Database}
				tone="terminal"
				title="No databases yet"
				description="Provision PostgreSQL, MySQL, MariaDB, MongoDB or Redis with generated credentials and a persistent volume, then schedule encrypted backups."
				actions={create}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center justify-between gap-3">
				<Input
					aria-label="Search databases"
					placeholder="Search by name, engine or project"
					leading={<MagnifyingGlass aria-hidden className="size-4" />}
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					wrapperClassName="w-full max-w-sm"
				/>
			</div>
			{shown.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={MagnifyingGlass}
					tone="terminal"
					title={`No database matches "${search.trim()}"`}
					actions={
						<Button variant="outline" onClick={() => setSearch("")}>
							Clear search
						</Button>
					}
				/>
			) : (
				<Table aria-label="Databases">
					<TableHeader>
						<TableRow>
							<TableHead>Name</TableHead>
							<TableHead>Engine</TableHead>
							<TableHead>Status</TableHead>
							<TableHead numeric>Volume</TableHead>
							<TableHead>Last backup</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{shown.map((d) => (
							<TableRow
								key={d.id}
								interactive
								tabIndex={0}
								onClick={() => void navigate(`/databases/${d.id}`)}
								onKeyDown={(e) => {
									if (e.key === "Enter") void navigate(`/databases/${d.id}`);
								}}
							>
								<TableCell>
									<Link
										to={`/databases/${d.id}`}
										onClick={(e) => e.stopPropagation()}
										className="num rounded text-[13px] font-medium text-fg hover:text-accent focus-ring"
									>
										{d.name}
									</Link>
									<span className="block text-xs text-faint">
										{d.projectName} / {d.environmentName}
									</span>
								</TableCell>
								<TableCell>
									<span className="inline-flex items-center gap-2">
										<Badge>{ENGINE_LABEL[d.engine]}</Badge>
										<span className="num text-xs text-muted">{d.version}</span>
									</span>
								</TableCell>
								<TableCell>
									<span className="inline-flex items-center gap-2">
										<span className="inline-flex items-center gap-2 text-[13px] text-fg">
											<StatusDot
												tone={STATUS_TONE[d.status]}
												live={d.status === "deploying"}
												label={STATUS_LABEL[d.status]}
											/>
											{STATUS_LABEL[d.status]}
										</span>
										<ImageUpdateBadge update={d.imageUpdate} />
										<ScanFixBadge scan={d.imageScan} />
									</span>
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{formatVolume(d.sizeGiB)}
								</TableCell>
								<TableCell>
									{!supportsBackups(d.engine) ? (
										<span className="text-xs text-faint">Not supported</span>
									) : d.lastBackup ? (
										<span className="inline-flex items-center gap-2 text-[13px] text-muted">
											<RunStatusDot status={d.lastBackup.status} />
											<span className="num">
												{relativeTime(d.lastBackup.finishedAt ?? d.lastBackup.startedAt)}
											</span>
											{d.lastBackup.sizeBytes === null ? null : (
												<span className="num text-xs text-faint">
													{formatBytes(d.lastBackup.sizeBytes)}
												</span>
											)}
										</span>
									) : (
										<span className="text-xs text-faint">Never</span>
									)}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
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

export function DatabasesPage() {
	const can = useCan();
	const [creating, setCreating] = useState(false);
	return (
		<RequirePermission permission="service:read">
			<div className="mx-auto w-full max-w-[1400px]">
				<SectionHeader
					id="databases"
					level={1}
					actions={
						can("service:create") ? (
							<Button
								variant="tint"
								leadingIcon={<Plus className="size-4" weight="bold" />}
								onClick={() => setCreating(true)}
							>
								New database
							</Button>
						) : null
					}
				/>
				<div className="mt-6">
					<DatabasesList onCreate={() => setCreating(true)} />
				</div>
				{creating ? <CreateDatabaseDialog open onOpenChange={setCreating} /> : null}
			</div>
		</RequirePermission>
	);
}
