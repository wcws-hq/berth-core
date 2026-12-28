import {
	ArrowSquareOut,
	CaretDown,
	Cube,
	DotsThree,
	FileZip,
	GitBranch,
	HardDrives,
	LockSimple,
	Package,
	Plus,
	Rows,
	SquaresFour,
	Stack,
} from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { newComposePath } from "@/features/compose/compose-model";
import { ENGINE_LABEL, type EngineId } from "@/features/databases/database-model";
import { EngineMark } from "@/features/databases/EngineMark";
import { NewButton } from "@/features/new/NewChooser";
import { newPath } from "@/features/new/new-paths";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { useMediaQuery } from "@/lib/use-media-query";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Segmented } from "@/ui/segmented";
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
import { relativeTime } from "./format";
import { ScanFixBadge } from "./image-scan";
import { ImageUpdateBadge } from "./image-update";
import { type NodeOptionsState, nodeLabel } from "./nodes";
import {
	databaseVersion,
	groupServices,
	type ServiceItem,
	shortSource,
	siteHref,
} from "./service-groups";
import { serviceState } from "./service-state";
import { useServicesView } from "./view-pref";

export interface ServicesTableProps {
	projectId: string;
	environmentId: string;
	environmentName: string;
	nodes: NodeOptionsState;
	canCreate: boolean;
}

export const newServicePath = (projectId: string, environmentId: string): string =>
	`/projects/${projectId}/services/new?env=${encodeURIComponent(environmentId)}`;

const servicePath = (projectId: string, serviceId: string): string =>
	`/projects/${projectId}/services/${serviceId}`;

/** A managed database opens on the Databases page, which has its Import data, Terminal and Backups tabs. */
const rowPath = (projectId: string, s: { id: string; kind: string }): string =>
	s.kind === "database" ? `/databases/${s.id}` : servicePath(projectId, s.id);

const PRIVATE_WORDS = "Private, only apps in this project";
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/* ------------------------------------------------------------------ pieces of a row */

const MARK_BOX =
	"grid size-7 shrink-0 place-items-center rounded-md border border-line-strong bg-surface-2 text-muted";

/** The leading mark: an icon for how an app is built, the engine mark for a database. Always the same box. */
function ServiceMark({ s }: { s: ServiceItem }) {
	if (s.kind === "database" && s.engine)
		return <EngineMark engine={s.engine as EngineId} size="sm" />;
	const Icon = s.source.type === "git" ? GitBranch : s.source.type === "upload" ? FileZip : Package;
	return (
		<span aria-hidden data-source={s.source.type} className={MARK_BOX}>
			<Icon className="size-4" />
		</span>
	);
}

function secondLine(s: ServiceItem): string {
	if (s.kind === "database") {
		const label = s.engine ? ENGINE_LABEL[s.engine as EngineId] : "Database";
		const version = databaseVersion(s.source);
		return version ? `${label} ${version}` : label;
	}
	return shortSource(s.source);
}

function NameCell({ s, projectId }: { s: ServiceItem; projectId: string }) {
	const sub = secondLine(s);
	return (
		<div className="flex min-w-0 items-center gap-3">
			<ServiceMark s={s} />
			<div className="min-w-0 flex-1">
				<Link
					to={rowPath(projectId, s)}
					onClick={stop}
					title={s.name}
					className="block truncate rounded-xs font-medium text-fg focus-ring"
				>
					{s.name}
				</Link>
				<span title={sub} className="block truncate text-xs text-muted">
					{sub}
				</span>
			</div>
		</div>
	);
}

function StatusCell({ s }: { s: ServiceItem }) {
	const state = serviceState(s);
	return (
		<div className="min-w-0" title={state.title}>
			<span className="flex items-center gap-2 text-fg">
				<StatusDot tone={state.tone} live={state.live} label={state.title} />
				<span className="truncate">{state.label}</span>
				{s.kind !== "database" && s.replicas > 1 ? (
					<Badge size="sm" mono title={`${s.replicas} replicas`}>
						x{s.replicas}
					</Badge>
				) : null}
				<ImageUpdateBadge update={s.imageUpdate} />
				<ScanFixBadge scan={s.imageScan} />
			</span>
			<span className="block truncate text-xs text-muted">Updated {relativeTime(s.updatedAt)}</span>
		</div>
	);
}

const CHIP = "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 text-xs";

/** The live address of an app as the primary chip, then a +N chip that lists the rest. */
function AddressCell({ s }: { s: ServiceItem }) {
	if (s.kind === "database") return <PrivateNote />;
	const [first, ...rest] = s.domains;
	if (!first) {
		return s.exposure === "internal" ? (
			<PrivateNote />
		) : (
			<span className="text-xs text-faint">No address yet</span>
		);
	}
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only stops the click from reaching the row; the controls inside are real links and buttons
		<span
			role="presentation"
			className="flex min-w-0 items-center gap-1.5"
			onClick={stop}
			onKeyDown={stop}
		>
			<a
				href={siteHref(first)}
				target="_blank"
				rel="noopener noreferrer"
				title={`Open ${first} in a new tab`}
				className={cn(
					CHIP,
					"min-w-0 border-accent-line bg-accent-soft text-accent transition-colors hover:bg-accent/20 focus-ring",
				)}
			>
				<span className="num truncate">{first}</span>
				<ArrowSquareOut aria-hidden className="size-3.5 shrink-0" />
				<span className="sr-only"> (opens in a new tab)</span>
			</a>
			{rest.length > 0 ? (
				<Popover>
					<PopoverTrigger asChild>
						<button
							type="button"
							aria-label={`${rest.length} more ${rest.length === 1 ? "address" : "addresses"}`}
							className={cn(
								CHIP,
								"num shrink-0 border-line-strong text-muted hover:text-fg focus-ring",
							)}
						>
							+{rest.length}
						</button>
					</PopoverTrigger>
					<PopoverContent className="w-auto max-w-[min(22rem,90vw)]">
						<ul className="flex flex-col gap-1.5">
							{rest.map((host) => (
								<li key={host}>
									<a
										href={siteHref(host)}
										target="_blank"
										rel="noopener noreferrer"
										className="num flex items-center gap-1.5 truncate text-[13px] text-fg underline-offset-4 hover:underline focus-ring"
									>
										<span className="truncate">{host}</span>
										<ArrowSquareOut aria-hidden className="size-3.5 shrink-0 text-faint" />
									</a>
								</li>
							))}
						</ul>
					</PopoverContent>
				</Popover>
			) : null}
		</span>
	);
}

function PrivateNote() {
	return (
		<span className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
			<LockSimple aria-hidden className="size-3.5 shrink-0 text-faint" />
			<span className="truncate" title={PRIVATE_WORDS}>
				{PRIVATE_WORDS}
			</span>
		</span>
	);
}

function ServerChip({ s, nodes }: { s: ServiceItem; nodes: NodeOptionsState }) {
	const label = s.nodeId ? nodeLabel(nodes, s.nodeId) : "Unassigned";
	return (
		<span
			className={cn(CHIP, "border-line-strong bg-white/[0.03] text-muted")}
			title={`Server: ${label}`}
		>
			<HardDrives aria-hidden className="size-3.5 shrink-0" />
			<span className="truncate">{label}</span>
		</span>
	);
}

/** The quiet actions of a row. Clicks inside never reach the row, so opening the menu does not open the page. */
function RowMenu({ s, projectId }: { s: ServiceItem; projectId: string }) {
	const navigate = useNavigate();
	const host = s.kind === "database" ? undefined : s.domains[0];
	const base = rowPath(projectId, s);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only stops the click from reaching the row; the controls inside are real buttons
		<span role="presentation" onClick={stop} onKeyDown={stop}>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<IconButton
						label={`Actions for ${s.name}`}
						icon={<DotsThree weight="bold" />}
						size="sm"
					/>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onSelect={() => void navigate(base)}>
						{s.kind === "database" ? "Open database" : "Open app"}
					</DropdownMenuItem>
					{host ? (
						<DropdownMenuItem onSelect={() => window.open(siteHref(host), "_blank", "noopener")}>
							Open site
						</DropdownMenuItem>
					) : null}
					{s.kind === "database" ? (
						<DropdownMenuItem onSelect={() => void navigate(`${base}?tab=dataImport`)}>
							Import data
						</DropdownMenuItem>
					) : (
						<>
							<DropdownMenuItem onSelect={() => void navigate(`${base}?tab=logs`)}>
								Logs
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => void navigate(`${base}?tab=domains`)}>
								Domains
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</span>
	);
}

/* ------------------------------------------------------------------ desktop table, mobile cards */

function ServiceTable({
	label,
	addressHeader,
	items,
	projectId,
	nodes,
}: {
	label: string;
	addressHeader: string;
	items: readonly ServiceItem[];
	projectId: string;
	nodes: NodeOptionsState;
}) {
	const navigate = useNavigate();
	return (
		<Table aria-label={label} className="table-fixed">
			<TableHeader>
				<TableRow>
					<TableHead className="w-[34%]">Name</TableHead>
					<TableHead className="w-[19%]">Status</TableHead>
					<TableHead className="w-[28%]">{addressHeader}</TableHead>
					<TableHead className="w-[13%] max-xl:hidden">Server</TableHead>
					<TableHead className="w-12">
						<span className="sr-only">Actions</span>
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((s) => (
					<TableRow key={s.id} interactive onClick={() => void navigate(rowPath(projectId, s))}>
						<TableCell className="h-14 py-2">
							<NameCell s={s} projectId={projectId} />
						</TableCell>
						<TableCell className="py-2">
							<StatusCell s={s} />
						</TableCell>
						<TableCell className="py-2">
							<AddressCell s={s} />
						</TableCell>
						<TableCell className="py-2 max-xl:hidden">
							<ServerChip s={s} nodes={nodes} />
						</TableCell>
						<TableCell className="py-2 text-right">
							<RowMenu s={s} projectId={projectId} />
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

function ServiceCards({
	label,
	items,
	projectId,
	nodes,
	grid,
}: {
	label: string;
	items: readonly ServiceItem[];
	projectId: string;
	nodes: NodeOptionsState;
	/** Several cards to a row instead of one, for the grid layout on a wide screen. */
	grid: boolean;
}) {
	// the name inside each card is the link; the whole card is not a second click target
	return (
		<ul
			aria-label={label}
			className={grid ? "grid gap-3 md:grid-cols-2 2xl:grid-cols-3" : "flex flex-col gap-2.5"}
		>
			{items.map((s) => (
				<li key={s.id} className="flex flex-col gap-3 rounded-lg border bg-surface-1 p-3.5">
					<div className="flex items-start gap-2">
						<div className="min-w-0 flex-1">
							<NameCell s={s} projectId={projectId} />
						</div>
						<RowMenu s={s} projectId={projectId} />
					</div>
					<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[13px]">
						<StatusCell s={s} />
						<ServerChip s={s} nodes={nodes} />
					</div>
					<AddressCell s={s} />
				</li>
			))}
		</ul>
	);
}

/* ------------------------------------------------------------------ groups */

function Group({
	id,
	title,
	count,
	action,
	empty,
	children,
}: {
	id: string;
	title: string;
	count: number;
	action: ReactNode;
	empty: ReactNode;
	children: ReactNode;
}) {
	return (
		<section aria-labelledby={`${id}-heading`} className="flex flex-col gap-3">
			<div className="flex items-center justify-between gap-3">
				<h2
					id={`${id}-heading`}
					className="flex items-center gap-2 text-[15px] font-medium tracking-tight text-fg"
				>
					{title}
					<Badge size="sm" mono>
						<span className="sr-only">{count === 1 ? "1 item" : `${count} items`}</span>
						<span aria-hidden>{count}</span>
					</Badge>
				</h2>
				{action}
			</div>
			{count === 0 ? (
				<div className="rounded-lg border border-dashed border-line-strong px-4 py-6 text-[13px] text-muted">
					{empty}
				</div>
			) : (
				children
			)}
		</section>
	);
}

export function ServicesTable({
	projectId,
	environmentId,
	environmentName,
	nodes,
	canCreate,
}: ServicesTableProps) {
	const trpc = useTRPC();
	const wide = useMediaQuery("(min-width: 768px)");
	const [view, setView] = useServicesView();
	const navigate = useNavigate();
	const query = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ environmentId, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];

	if (query.isPending) return <TableSkeleton rows={4} columns={5} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load services"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isRefetching}
			/>
		);
	}
	const target = { projectId, environmentId };
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Cube}
				title={`Nothing in ${environmentName} yet`}
				description="Start with an app from a Git repository or a Docker image, or add a database. We set up the rest."
				actions={
					canCreate ? (
						<NewButton target={target} label="New app or database" />
					) : (
						<p className="text-xs text-faint">You do not have permission to create apps.</p>
					)
				}
			/>
		);
	}

	const { apps, databases } = groupServices(items);
	const appsLabel = `Apps in ${environmentName}`;
	const databasesLabel = `Databases in ${environmentName}`;
	return (
		<div className="flex flex-col gap-10">
			{wide ? (
				<div className="-mb-4 flex justify-end">
					<Segmented
						label="Layout"
						value={view}
						onValueChange={setView}
						options={[
							{
								value: "list",
								label: (
									<>
										<Rows aria-hidden className="size-4" />
										List
									</>
								),
							},
							{
								value: "grid",
								label: (
									<>
										<SquaresFour aria-hidden className="size-4" />
										Grid
									</>
								),
							},
						]}
					/>
				</div>
			) : null}
			<Group
				id="apps"
				title="Apps"
				count={apps.length}
				action={
					canCreate ? (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="tint"
									size="sm"
									leadingIcon={<Plus className="size-3.5" weight="bold" />}
									trailingIcon={<CaretDown className="size-3" weight="bold" />}
								>
									New app
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem
									icon={<GitBranch />}
									onSelect={() => void navigate(newPath("git", target))}
								>
									From a Git repository
								</DropdownMenuItem>
								<DropdownMenuItem
									icon={<Package />}
									onSelect={() => void navigate(newPath("image", target))}
								>
									From a Docker image
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem
									icon={<Stack />}
									onSelect={() => void navigate(newComposePath(projectId, environmentId))}
								>
									Compose stack
								</DropdownMenuItem>
								<DropdownMenuItem
									icon={<Cube />}
									onSelect={() => void navigate(newServicePath(projectId, environmentId))}
								>
									Full service form
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					) : null
				}
				empty="No apps yet. Deploy one from a Git repository or a Docker image."
			>
				{wide && view === "list" ? (
					<ServiceTable
						label={appsLabel}
						addressHeader="Address"
						items={apps}
						projectId={projectId}
						nodes={nodes}
					/>
				) : (
					<ServiceCards
						label={appsLabel}
						items={apps}
						projectId={projectId}
						nodes={nodes}
						grid={wide}
					/>
				)}
			</Group>
			<Group
				id="databases"
				title="Databases"
				count={databases.length}
				action={
					canCreate ? (
						<Button asChild variant="tint" size="sm">
							<Link to={newPath("database", target)}>
								<Plus aria-hidden className="size-3.5" weight="bold" />
								New database
							</Link>
						</Button>
					) : null
				}
				empty="No databases yet. Add PostgreSQL, MySQL, MariaDB, MongoDB or Redis."
			>
				{wide && view === "list" ? (
					<ServiceTable
						label={databasesLabel}
						addressHeader="Access"
						items={databases}
						projectId={projectId}
						nodes={nodes}
					/>
				) : (
					<ServiceCards
						label={databasesLabel}
						items={databases}
						projectId={projectId}
						nodes={nodes}
						grid={wide}
					/>
				)}
			</Group>
			{query.hasNextPage ? (
				<Button
					variant="outline"
					className="self-center"
					loading={query.isFetchingNextPage}
					onClick={() => void query.fetchNextPage()}
				>
					Load more
				</Button>
			) : null}
		</div>
	);
}
