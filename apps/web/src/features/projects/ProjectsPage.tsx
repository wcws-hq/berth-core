import {
	ArrowUpRight,
	FileArrowUp,
	MagnifyingGlass,
	Plus,
	Stack,
	Tag,
} from "@phosphor-icons/react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { NewButton } from "@/features/new/NewChooser";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { SpotlightTile } from "@/ui/spotlight-tile";
import { MetricValue } from "@/ui/text-motion";
import { CreateProjectDialog } from "./CreateProjectDialog";
import { ImportProjectDialog } from "./ImportProjectDialog";
import { filterProjects, type ProjectStats, projectStats, sortByActivity } from "./project-model";
import { TagChips } from "./TagChip";
import { ManageTagsDialog } from "./TagDialogs";
import { TagFilter } from "./TagFilter";
import {
	knownFilterIds,
	parseTagFilter,
	serializeTagFilter,
	sortTags,
	type TagLike,
} from "./tag-model";

interface TileProject {
	id: string;
	name: string;
	slug: string;
	description: string;
	environmentCount?: number;
	tags?: readonly TagLike[];
}

function Stat({
	label,
	value,
	suffix,
	big,
}: {
	label: string;
	value: number | null;
	suffix?: string;
	big?: boolean;
}) {
	return (
		<div className="min-w-0">
			<dt className="eyebrow">{label}</dt>
			<dd
				className={cn("num mt-1 text-fg", big ? "text-3xl font-medium tracking-tight" : "text-lg")}
			>
				{value === null ? (
					<Skeleton className="mt-1 h-5 w-8" />
				) : (
					<MetricValue value={value} duration={0.9} suffix={suffix} />
				)}
			</dd>
		</div>
	);
}

function ProjectTile({
	project,
	stats,
	approximate,
	featured,
}: {
	project: TileProject;
	stats: ProjectStats | undefined;
	approximate: boolean;
	featured: boolean;
}) {
	return (
		<Link
			to={`/projects/${project.id}`}
			className={cn("group block rounded-lg focus-ring", featured && "sm:col-span-2 xl:row-span-2")}
		>
			<SpotlightTile
				className={cn("flex h-full flex-col", featured ? "min-h-64 p-6!" : "min-h-40")}
			>
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<h2
							className={cn(
								"truncate font-medium tracking-tight text-fg",
								featured ? "text-xl" : "text-[15px]",
							)}
						>
							{project.name}
						</h2>
						<p className="num mt-0.5 truncate text-xs text-faint">{project.slug}</p>
					</div>
					<ArrowUpRight
						aria-hidden
						className="size-4 shrink-0 text-faint transition-[transform,color] duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-accent"
					/>
				</div>
				{project.description ? (
					<p
						className={cn(
							"mt-3 text-[13px] leading-relaxed text-muted",
							featured ? "line-clamp-4 max-w-[48ch]" : "line-clamp-2",
						)}
					>
						{project.description}
					</p>
				) : null}
				{project.tags && project.tags.length > 0 ? (
					<TagChips tags={sortTags(project.tags)} className="mt-3" />
				) : null}
				<dl className="mt-auto grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-6 gap-y-3 pt-6">
					<Stat
						label={featured ? "Environments" : "Envs"}
						value={project.environmentCount ?? 0}
						big={featured}
					/>
					<Stat
						label="Services"
						value={stats ? stats.services : null}
						big={featured}
						{...(approximate ? { suffix: "+" } : {})}
					/>
					<div className="min-w-0">
						<dt className="eyebrow">Active</dt>
						<dd className={cn("mt-1 truncate text-muted", featured ? "text-sm" : "text-[13px]")}>
							{stats ? relativeTime(stats.lastActivity) : <Skeleton className="mt-1 h-4 w-14" />}
						</dd>
					</div>
				</dl>
			</SpotlightTile>
		</Link>
	);
}

function NewProjectTile({ onClick }: { onClick: () => void }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="group flex min-h-40 flex-col items-start justify-between rounded-lg border border-dashed border-line-strong p-4 text-left transition-colors hover:border-accent-line hover:bg-accent-soft/40 focus-ring"
		>
			<Plus
				aria-hidden
				className="size-5 text-muted transition-colors group-hover:text-accent"
				weight="bold"
			/>
			<span>
				<span className="block text-[13px] font-medium text-fg">New project</span>
				<span className="mt-0.5 block text-xs text-muted">
					Group services by product and environment.
				</span>
			</span>
		</button>
	);
}

function ConceptSteps() {
	const steps = [
		{ label: "Project", example: "storefront", note: "one product" },
		{ label: "Environment", example: "production", note: "its own services and secrets" },
		{ label: "Service", example: "storefront-api", note: "one running workload" },
	];
	return (
		<ol className="mx-auto grid max-w-xl gap-px overflow-hidden rounded-lg border bg-line text-left sm:grid-cols-3">
			{steps.map((s, i) => (
				<li key={s.label} className="bg-surface-1 p-3">
					<p className="eyebrow">
						{i + 1}. {s.label}
					</p>
					<p className="num mt-1.5 text-[13px] text-fg">{s.example}</p>
					<p className="mt-0.5 text-xs text-muted">{s.note}</p>
				</li>
			))}
		</ol>
	);
}

export function ProjectsPage() {
	const trpc = useTRPC();
	const can = useCan();
	const [params, setParams] = useSearchParams();
	const [search, setSearch] = useState("");
	const [creating, setCreating] = useState(false);
	const [importing, setImporting] = useState(false);
	const [managingTags, setManagingTags] = useState(false);

	// Tags are an organization-wide list (at most 200), loaded once for the filter.
	const tags = useQuery(trpc.tag.list.queryOptions({ limit: 200 }));
	const tagList: readonly TagLike[] = tags.data?.items ?? [];
	const requestedTags = parseTagFilter(params.get("tags"));
	// A tag that was deleted since the link was made must not hide every project.
	const tagIds = tags.data ? knownFilterIds(requestedTags, tagList) : requestedTags;
	const filtered = tagIds.length > 0;
	const setTagFilter = (ids: string[]) => {
		const copy = new URLSearchParams(params);
		const value = serializeTagFilter(ids);
		if (value === null) copy.delete("tags");
		else copy.set("tags", value);
		setParams(copy, { replace: true });
	};

	const projects = useInfiniteQuery(
		trpc.project.list.infiniteQueryOptions(
			{ limit: 50, ...(filtered ? { tagIds } : {}) },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				placeholderData: keepPreviousData,
			},
		),
	);
	// service counts and activity are derived from one page of up to 200 services across the org
	const services = useQuery(trpc.service.list.queryOptions({ limit: 200 }));

	const items = useMemo(() => projects.data?.pages.flatMap((p) => p.items) ?? [], [projects.data]);
	const stats = useMemo(
		() => (services.data ? projectStats(items, services.data.items) : null),
		[items, services.data],
	);
	const approximate = Boolean(services.data?.nextCursor);
	const visible = useMemo(
		() => sortByActivity(filterProjects(items, search), stats ?? new Map()),
		[items, search, stats],
	);

	const canCreate = can("project:create");
	const newButton = canCreate ? (
		<Button
			variant="tint"
			onClick={() => setCreating(true)}
			leadingIcon={<Plus className="size-4" weight="bold" />}
		>
			New project
		</Button>
	) : null;
	const importButton =
		canCreate && can("environment:create") && can("service:create") ? (
			<Button
				variant="outline"
				onClick={() => setImporting(true)}
				leadingIcon={<FileArrowUp className="size-4" />}
			>
				Import
			</Button>
		) : null;
	const headerActions =
		importButton || newButton ? (
			<div className="flex flex-wrap gap-2">
				{importButton}
				{newButton}
				<NewButton variant="primary" label="New app or database" />
			</div>
		) : null;

	let body: ReactNode;
	if (projects.isPending) {
		body = (
			<div
				className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
				aria-busy="true"
				data-loading="projects"
			>
				<Skeleton className="h-64 sm:col-span-2 xl:row-span-2" />
				{["a", "b", "c", "d"].map((k) => (
					<Skeleton key={k} className="h-40" />
				))}
			</div>
		);
	} else if (projects.isError) {
		body = (
			<ErrorState
				title="Could not load projects"
				error={projects.error}
				onRetry={() => void projects.refetch()}
				retrying={projects.isRefetching}
			/>
		);
	} else if (items.length === 0 && !filtered) {
		body = (
			<EmptyState
				icon={Stack}
				tone="configuration"
				title="No projects yet"
				description="A project groups the services of one product across its environments. Create one, add a production environment, then deploy your first service."
				actions={headerActions}
			>
				<ConceptSteps />
			</EmptyState>
		);
	} else if (visible.length === 0) {
		body = (
			<EmptyState
				variant="inline"
				icon={MagnifyingGlass}
				tone="configuration"
				title={
					search.trim() === ""
						? "No project has these tags"
						: `No project matches "${search.trim()}"`
				}
				description={
					filtered
						? "Projects match when they carry at least one of the selected tags."
						: "Search looks at project names, slugs and descriptions."
				}
				actions={
					<Button
						variant="outline"
						onClick={() => {
							setSearch("");
							setTagFilter([]);
						}}
					>
						{filtered ? "Clear filters" : "Clear search"}
					</Button>
				}
			/>
		);
	} else {
		body = (
			<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
				{visible.map((p, i) => (
					<ProjectTile
						key={p.id}
						project={p}
						stats={stats?.get(p.id)}
						approximate={approximate}
						featured={i === 0 && search.trim() === "" && visible.length > 2}
					/>
				))}
				{canCreate && search.trim() === "" && !filtered ? (
					<NewProjectTile onClick={() => setCreating(true)} />
				) : null}
			</div>
		);
	}

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader id="projects" level={1} actions={items.length > 0 ? headerActions : null} />
			{items.length > 0 || filtered ? (
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
						<div className="w-full sm:w-72">
							<Input
								type="search"
								aria-label="Search projects"
								placeholder="Search projects"
								value={search}
								leading={<MagnifyingGlass className="size-4" />}
								onChange={(e) => setSearch(e.target.value)}
							/>
						</div>
						<TagFilter tags={tagList} selected={tagIds} onChange={setTagFilter} />
						{can("project:update") ? (
							<Button
								variant="ghost"
								leadingIcon={<Tag className="size-4" />}
								onClick={() => setManagingTags(true)}
							>
								Manage tags
							</Button>
						) : null}
					</div>
					<p className="text-xs text-muted" aria-live="polite">
						<span className="num text-fg">{visible.length}</span> of{" "}
						<span className="num">{items.length}</span> project{items.length === 1 ? "" : "s"}
					</p>
				</div>
			) : null}
			{body}
			{projects.hasNextPage ? (
				<Button
					variant="outline"
					className="self-center"
					loading={projects.isFetchingNextPage}
					onClick={() => void projects.fetchNextPage()}
				>
					Load more projects
				</Button>
			) : null}
			<CreateProjectDialog open={creating} onOpenChange={setCreating} />
			<ImportProjectDialog open={importing} onOpenChange={setImporting} />
			<ManageTagsDialog open={managingTags} onOpenChange={setManagingTags} />
		</div>
	);
}
