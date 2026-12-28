import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo } from "react";
import { useDrainPages } from "@/features/services/hooks";
import type { NodeOptionsState } from "@/features/services/nodes";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useTRPC } from "@/lib/trpc";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { Tooltip } from "@/ui/tooltip";

/** Where the new thing goes: an existing project and environment, or a project that is created with it. */
export type Target =
	| { kind: "existing"; projectId: string; environmentId: string }
	| { kind: "new"; name: string };

const NEW_PROJECT = "__new__";
const DEFAULT_NEW_PROJECT_NAME = "My project";

function Chip({ children, hint }: { children: string; hint: string }) {
	return (
		<Tooltip content={hint}>
			<button
				type="button"
				className="inline-flex h-7 items-center rounded-md border border-line-strong bg-white/[0.03] px-2 text-xs text-muted focus-ring"
			>
				{children}
			</button>
		</Tooltip>
	);
}

/**
 * "Deploying to [project] [environment] on [server]": the one line that says where things end up. A project
 * picker with "Create a new project", the environment as a quiet chip that becomes a picker only when there is
 * a choice, and the server the same way. Nothing here has to be touched to deploy.
 */
export function WhereLine({
	target,
	onTarget,
	nodes,
	nodeId,
	onNodeId,
	preselect,
	disabled,
}: {
	target: Target | null;
	onTarget: (next: Target) => void;
	nodes: NodeOptionsState;
	nodeId: string;
	onNodeId: (id: string) => void;
	/** Project and environment named by the page address, used once as the starting choice. */
	preselect?: { projectId?: string | null; environmentId?: string | null };
	disabled?: boolean;
}) {
	const trpc = useTRPC();
	const ids = useId();
	const projects = useInfiniteQuery(
		trpc.project.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(projects);
	const projectItems = useMemo(
		() => projects.data?.pages.flatMap((p) => p.items) ?? [],
		[projects.data],
	);
	const projectId = target?.kind === "existing" ? target.projectId : "";
	const environments = useEnvironmentsOfProject(projectId);
	const projectsReady = !projects.isPending && !projects.hasNextPage;

	// the starting choice: the project of the page address, else the only or newest project, else a new one
	useEffect(() => {
		if (target !== null || !projectsReady) return;
		const wanted = projectItems.find((p) => p.id === preselect?.projectId) ?? projectItems[0];
		onTarget(
			wanted
				? { kind: "existing", projectId: wanted.id, environmentId: "" }
				: { kind: "new", name: DEFAULT_NEW_PROJECT_NAME },
		);
	}, [target, projectsReady, projectItems, preselect?.projectId, onTarget]);

	// the environment of the chosen project: the one in the page address, else the first
	useEffect(() => {
		if (target?.kind !== "existing" || target.environmentId !== "" || environments.isPending)
			return;
		const wanted =
			environments.items.find((e) => e.id === preselect?.environmentId) ?? environments.items[0];
		if (wanted) onTarget({ ...target, environmentId: wanted.id });
	}, [target, environments.isPending, environments.items, preselect?.environmentId, onTarget]);

	const online = nodes.options.filter((n) => n.status === "online");
	useEffect(() => {
		if (nodeId !== "" || nodes.loading) return;
		const pick = online[0] ?? nodes.options[0];
		if (pick) onNodeId(pick.id);
	}, [nodeId, nodes.loading, nodes.options, online, onNodeId]);

	if (target === null || projects.isError) {
		return projects.isError ? null : <Skeleton className="h-12 w-full" />;
	}

	const selected = target.kind === "new" ? NEW_PROJECT : target.projectId;
	const serverChoices = online.length > 1 ? online : [];
	const server = nodes.options.find((n) => n.id === nodeId);
	return (
		<section
			aria-label="Where this goes"
			className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-surface-1 px-3.5 py-2.5 text-[13px]"
		>
			<span className="text-muted">Deploying to</span>
			<div className="w-44">
				<label htmlFor={`${ids}-project`} className="sr-only">
					Project
				</label>
				<Select
					id={`${ids}-project`}
					size="sm"
					disabled={disabled}
					value={selected}
					options={[
						...projectItems.map((p) => ({ value: p.id, label: p.name })),
						{ value: NEW_PROJECT, label: "Create a new project" },
					]}
					onValueChange={(value) =>
						onTarget(
							value === NEW_PROJECT
								? { kind: "new", name: target.kind === "new" ? target.name : "" }
								: { kind: "existing", projectId: value, environmentId: "" },
						)
					}
				/>
			</div>
			{target.kind === "new" ? (
				<>
					<div className="w-48">
						<label htmlFor={`${ids}-name`} className="sr-only">
							New project name
						</label>
						<Input
							id={`${ids}-name`}
							size="sm"
							value={target.name}
							disabled={disabled}
							autoComplete="off"
							placeholder="Project name"
							onChange={(e) => onTarget({ kind: "new", name: e.target.value })}
						/>
					</div>
					<Chip hint="A project groups the apps and databases of one product. Environments such as production and staging keep versions apart.">
						production (created with it)
					</Chip>
				</>
			) : environments.items.length > 1 ? (
				<div className="w-36">
					<label htmlFor={`${ids}-env`} className="sr-only">
						Environment
					</label>
					<Select
						id={`${ids}-env`}
						size="sm"
						disabled={disabled}
						value={target.environmentId}
						options={environments.items.map((e) => ({ value: e.id, label: e.name }))}
						onValueChange={(value) => onTarget({ ...target, environmentId: value })}
					/>
				</div>
			) : (
				<Chip hint="The environment keeps this version of the project apart from others, like production and staging.">
					{environments.items[0]?.name ?? "production (created with it)"}
				</Chip>
			)}
			<span className="text-muted">on</span>
			{serverChoices.length > 0 ? (
				<div className="w-40">
					<label htmlFor={`${ids}-server`} className="sr-only">
						Server
					</label>
					<Select
						id={`${ids}-server`}
						size="sm"
						disabled={disabled}
						value={nodeId}
						options={serverChoices.map((n) => ({ value: n.id, label: n.name }))}
						onValueChange={onNodeId}
					/>
				</div>
			) : (
				<Chip hint="The server your app runs on.">{server?.name ?? "no server"}</Chip>
			)}
		</section>
	);
}
