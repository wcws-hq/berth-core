import {
	Copy,
	DotsThree,
	FolderSimple,
	Lock,
	PencilSimple,
	Plus,
	Tag,
	Trash,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { StacksPanel } from "@/features/compose/StacksPanel";
import { useCan } from "@/features/org/use-me";
import { SecretsPanel } from "@/features/secrets/SecretsPanel";
import { relativeTime } from "@/features/services/format";
import { ServicesTable } from "@/features/services/ServicesTable";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionTabList } from "@/ui/section-tabs";
import { Segmented } from "@/ui/segmented";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsContent } from "@/ui/tabs";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import {
	CloneEnvironmentDialog,
	EditProjectDialog,
	EnvironmentDialog,
	type EnvironmentLike,
} from "./EnvironmentDialogs";
import { ExportProjectButton } from "./ExportProjectButton";
import { TagChips } from "./TagChip";
import { ProjectTagsDialog } from "./TagDialogs";
import { sortTags } from "./tag-model";

interface EnvironmentRow extends EnvironmentLike {
	createdAt: string;
}

function useHasServices(filter: { environmentId: string } | { projectId: string }) {
	const trpc = useTRPC();
	const query = useQuery(trpc.service.list.queryOptions({ ...filter, limit: 1 }));
	return { loading: query.isPending, has: (query.data?.items.length ?? 0) > 0 };
}

function EnvironmentPanel({
	projectId,
	environment,
	onDeleted,
}: {
	projectId: string;
	environment: EnvironmentRow;
	onDeleted: () => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const nodes = useNodeOptions();
	const [params, setParams] = useSearchParams();
	const [editing, setEditing] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [cloning, setCloning] = useState(false);
	const navigate = useNavigate();
	const { has: hasServices, loading } = useHasServices({ environmentId: environment.id });
	const remove = useMutation(trpc.environment.delete.mutationOptions());
	const requestedView = params.get("view");
	const view =
		requestedView === "secrets" || requestedView === "stacks" ? requestedView : "services";

	const canCreateService = can("service:create");
	const deleteBlocked = hasServices ? "Delete this environment's services first." : null;

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
					<Tooltip
						content={
							environment.podSecurity === "restricted"
								? "Restricted means apps here run with limited system access, which is the safest setting."
								: "Baseline means apps here may use some extra system access. Use it only when an app needs it."
						}
					>
						<button type="button" className="rounded-full focus-ring">
							<Badge tone={environment.podSecurity === "restricted" ? "accent" : "warn"} size="sm">
								<Lock aria-hidden className="size-3" weight="fill" />
								{environment.podSecurity === "restricted" ? "Restricted" : "Baseline"}
							</Badge>
						</button>
					</Tooltip>
					<span>Environment created {relativeTime(environment.createdAt)}</span>
				</div>
				{can("environment:update") || can("environment:create") || can("environment:delete") ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								variant="outline"
								size="sm"
								leadingIcon={<DotsThree className="size-4" weight="bold" />}
							>
								Manage environment
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{can("environment:update") ? (
								<DropdownMenuItem icon={<PencilSimple />} onSelect={() => setEditing(true)}>
									Edit environment
								</DropdownMenuItem>
							) : null}
							{can("environment:create") ? (
								<DropdownMenuItem icon={<Copy />} onSelect={() => setCloning(true)}>
									Clone environment
								</DropdownMenuItem>
							) : null}
							{can("environment:delete") ? (
								<DropdownMenuItem
									tone="danger"
									icon={<Trash />}
									disabled={loading || hasServices}
									onSelect={() => setDeleting(true)}
								>
									{deleteBlocked ?? "Delete environment"}
								</DropdownMenuItem>
							) : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>

			<Tabs
				value={view}
				onValueChange={(next) => {
					const copy = new URLSearchParams(params);
					if (next === "services") copy.delete("view");
					else copy.set("view", next);
					setParams(copy, { replace: true });
				}}
			>
				<SectionTabList
					label="Project sections"
					items={[
						{ id: "services" },
						{ id: "stacks" },
						...(can("secret:read") ? [{ id: "secrets" as const }] : []),
					]}
				/>
				<TabsContent value="services">
					<ServicesTable
						projectId={projectId}
						environmentId={environment.id}
						environmentName={environment.name}
						nodes={nodes}
						canCreate={canCreateService}
					/>
				</TabsContent>
				<TabsContent value="stacks">
					<StacksPanel projectId={projectId} environmentId={environment.id} />
				</TabsContent>
				<TabsContent value="secrets">
					<SecretsPanel environmentId={environment.id} environmentName={environment.name} />
				</TabsContent>
			</Tabs>

			<EnvironmentDialog
				projectId={projectId}
				environment={environment}
				open={editing}
				onOpenChange={setEditing}
			/>
			<CloneEnvironmentDialog
				environment={environment}
				projectId={projectId}
				open={cloning}
				onOpenChange={setCloning}
				onOpen={(id, targetProject) => void navigate(`/projects/${targetProject}?env=${id}`)}
			/>
			<ConfirmDialog
				open={deleting}
				onOpenChange={setDeleting}
				title={`Delete ${environment.name}?`}
				description="Its secrets are deleted with it. This cannot be undone."
				confirmLabel="Delete environment"
				tone="danger"
				requireText={environment.name}
				onConfirm={async () => {
					try {
						await remove.mutateAsync({ id: environment.id });
						void queryClient.invalidateQueries(trpc.environment.pathFilter());
						void queryClient.invalidateQueries(trpc.project.pathFilter());
						toast.success("Environment deleted", { description: environment.name });
						onDeleted();
					} catch (e) {
						toast.error("Could not delete the environment", { description: apiError(e).message });
					}
				}}
			/>
		</div>
	);
}

const QUICK_ENVIRONMENTS = ["production", "staging"] as const;

function NoEnvironments({
	canCreate,
	onCreate,
}: {
	canCreate: boolean;
	onCreate: (name: string) => void;
}) {
	return (
		<EmptyState
			icon={FolderSimple}
			title="This project has no environments"
			description="Environments separate the same product at different stages, for example production and staging. Each one has its own services, secrets and network boundary."
			actions={
				canCreate ? (
					<div className="flex flex-wrap justify-center gap-2">
						{QUICK_ENVIRONMENTS.map((name, i) => (
							<Button
								key={name}
								variant={i === 0 ? "primary" : "outline"}
								onClick={() => onCreate(name)}
								leadingIcon={<Plus className="size-4" weight="bold" />}
							>
								Create {name}
							</Button>
						))}
					</div>
				) : (
					<p className="text-xs text-faint">You do not have permission to create environments.</p>
				)
			}
		/>
	);
}

export function ProjectPage() {
	const { projectId = "" } = useParams();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const [params, setParams] = useSearchParams();
	const [creatingEnv, setCreatingEnv] = useState<string | null>(null);
	const [editingProject, setEditingProject] = useState(false);
	const [editingTags, setEditingTags] = useState(false);
	const [deletingProject, setDeletingProject] = useState(false);

	const project = useQuery(trpc.project.get.queryOptions({ id: projectId }));
	const envQuery = useEnvironmentsOfProject(projectId);
	const ordered: EnvironmentRow[] = envQuery.items;
	const requested = params.get("env");
	const selected = ordered.find((e) => e.id === requested) ?? ordered[0];

	const hasServices = useHasServices({ projectId });
	const removeProject = useMutation(trpc.project.delete.mutationOptions());

	const selectEnvironment = (id: string) => {
		const copy = new URLSearchParams(params);
		copy.set("env", id);
		copy.delete("view");
		setParams(copy, { replace: true });
	};

	if (project.isPending) {
		return (
			<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
				<Skeleton className="h-4 w-48" />
				<Skeleton className="h-9 w-72" />
				<Skeleton className="h-9 w-full max-w-md" />
				<Skeleton className="h-48 w-full" />
			</div>
		);
	}
	if (project.isError) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<ErrorState
					title="Could not open this project"
					description="It may have been deleted, or it belongs to another organization."
					error={project.error}
					onRetry={() => void project.refetch()}
					retrying={project.isRefetching}
					actions={
						<Button asChild variant="outline">
							<Link to="/projects">All projects</Link>
						</Button>
					}
				/>
			</div>
		);
	}

	const data = project.data;
	const canUpdate = can("project:update");
	const canDelete = can("project:delete");

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[{ label: "Projects", to: "/projects" }, { label: data.name }]}
					className="sm:hidden"
				/>
				<PageHeader
					title={data.name}
					eyebrow={data.slug}
					description={data.description || undefined}
					actions={
						<div className="flex items-center gap-2">
							<ExportProjectButton projectId={data.id} slug={data.slug} />
							{canUpdate || canDelete ? (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											variant="outline"
											leadingIcon={<DotsThree className="size-4" weight="bold" />}
										>
											Manage project
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										{canUpdate ? (
											<DropdownMenuItem
												icon={<PencilSimple />}
												onSelect={() => setEditingProject(true)}
											>
												Edit project
											</DropdownMenuItem>
										) : null}
										{canUpdate ? (
											<DropdownMenuItem icon={<Tag />} onSelect={() => setEditingTags(true)}>
												Edit tags
											</DropdownMenuItem>
										) : null}
										{canUpdate && canDelete ? <DropdownMenuSeparator /> : null}
										{canDelete ? (
											<DropdownMenuItem
												tone="danger"
												icon={<Trash />}
												disabled={hasServices.has}
												onSelect={() => setDeletingProject(true)}
											>
												{hasServices.has ? "Delete (remove services first)" : "Delete project"}
											</DropdownMenuItem>
										) : null}
									</DropdownMenuContent>
								</DropdownMenu>
							) : null}
						</div>
					}
				/>
				{data.tags && data.tags.length > 0 ? (
					<TagChips tags={sortTags(data.tags)} max={10} />
				) : null}
			</div>

			{envQuery.isPending ? (
				<Skeleton className="h-9 w-80" />
			) : envQuery.isError ? (
				<ErrorState
					title="Could not load environments"
					error={envQuery.error}
					onRetry={() => void envQuery.refetch()}
					retrying={envQuery.isRefetching}
				/>
			) : !selected ? (
				<NoEnvironments canCreate={can("environment:create")} onCreate={setCreatingEnv} />
			) : (
				<div className="flex flex-col gap-5">
					<div className="flex flex-wrap items-center gap-3">
						<span className="eyebrow">Environment</span>
						<Segmented
							label="Environment"
							value={selected.id}
							options={ordered.map((e) => ({ value: e.id, label: e.name }))}
							onValueChange={selectEnvironment}
						/>
						{can("environment:create") ? (
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setCreatingEnv("")}
								leadingIcon={<Plus className="size-3.5" weight="bold" />}
							>
								<span className="max-sm:sr-only">New environment</span>
							</Button>
						) : null}
					</div>
					<EnvironmentPanel
						key={selected.id}
						projectId={projectId}
						environment={selected}
						onDeleted={() => {
							const copy = new URLSearchParams(params);
							copy.delete("env");
							copy.delete("view");
							setParams(copy, { replace: true });
						}}
					/>
				</div>
			)}

			<EnvironmentDialog
				projectId={projectId}
				open={creatingEnv !== null}
				onOpenChange={(o) => !o && setCreatingEnv(null)}
				suggestedName={creatingEnv ?? ""}
				onSaved={selectEnvironment}
			/>
			<EditProjectDialog project={data} open={editingProject} onOpenChange={setEditingProject} />
			<ProjectTagsDialog project={data} open={editingTags} onOpenChange={setEditingTags} />
			<ConfirmDialog
				open={deletingProject}
				onOpenChange={setDeletingProject}
				title={`Delete ${data.name}?`}
				description={
					<>
						Its environments and secrets are deleted with it.{" "}
						<span className="text-fg">This cannot be undone.</span>
					</>
				}
				confirmLabel="Delete project"
				tone="danger"
				requireText={data.name}
				onConfirm={async () => {
					try {
						await removeProject.mutateAsync({ id: data.id });
						void queryClient.invalidateQueries(trpc.project.pathFilter());
						void queryClient.invalidateQueries(trpc.environment.pathFilter());
						toast.success("Project deleted", { description: data.name });
						void navigate("/projects", { replace: true });
					} catch (e) {
						toast.error("Could not delete the project", { description: apiError(e).message });
					}
				}}
			/>
		</div>
	);
}
