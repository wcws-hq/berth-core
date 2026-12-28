import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useDrainPages } from "@/features/services/hooks";
import { NODE_STATUS_TONE } from "@/features/services/nodes";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { useTRPC } from "@/lib/trpc";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";

interface Target {
	projectId: string;
	environmentId: string;
	nodeId: string;
}

export interface TargetFieldsProps {
	value: Target;
	/** Receives only the fields that changed, so simultaneous preselections never overwrite each other. */
	onChange: (patch: Partial<Target>) => void;
	errors?: Partial<Record<keyof Target, string | undefined>>;
	disabled?: boolean;
}

/**
 * Project, environment and server or cluster for anything that creates services (templates,
 * databases). A choice that has exactly one candidate is preselected.
 */
export function TargetFields({ value, onChange, errors = {}, disabled }: TargetFieldsProps) {
	const trpc = useTRPC();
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
	const environments = useEnvironmentsOfProject(value.projectId);
	const nodes = useNodeOptions();

	const onlineNodes = nodes.options.filter((n) => n.status === "online");

	useEffect(() => {
		if (value.projectId === "" && projectItems.length === 1 && projectItems[0]) {
			onChange({ projectId: projectItems[0].id });
		}
	}, [projectItems, value.projectId, onChange]);
	useEffect(() => {
		if (value.environmentId === "" && environments.items.length === 1 && environments.items[0]) {
			onChange({ environmentId: environments.items[0].id });
		}
	}, [environments.items, value.environmentId, onChange]);
	useEffect(() => {
		if (value.nodeId === "" && onlineNodes.length === 1 && onlineNodes[0]) {
			onChange({ nodeId: onlineNodes[0].id });
		}
	}, [onlineNodes, value.nodeId, onChange]);

	return (
		<div className="grid gap-4 sm:grid-cols-2">
			<Field label="Project" required error={errors.projectId ?? null}>
				{projects.isPending ? (
					<Skeleton className="h-8 w-full" />
				) : (
					<Select
						placeholder={projectItems.length === 0 ? "No projects yet" : "Select a project"}
						disabled={disabled || projectItems.length === 0}
						value={value.projectId}
						options={projectItems.map((p) => ({ value: p.id, label: p.name, hint: p.slug }))}
						onValueChange={(projectId) => onChange({ projectId, environmentId: "" })}
					/>
				)}
			</Field>
			<Field label="Environment" required error={errors.environmentId ?? null}>
				{environments.isPending ? (
					<Skeleton className="h-8 w-full" />
				) : (
					<Select
						placeholder={
							value.projectId === ""
								? "Pick a project first"
								: environments.items.length === 0
									? "No environments"
									: "Select an environment"
						}
						disabled={disabled || environments.items.length === 0}
						value={value.environmentId}
						options={environments.items.map((e) => ({ value: e.id, label: e.name, hint: e.slug }))}
						onValueChange={(environmentId) => onChange({ environmentId })}
					/>
				)}
			</Field>
			<Field
				label="Server or cluster"
				required
				error={errors.nodeId ?? null}
				className="sm:col-span-2"
				helper={
					nodes.available && !nodes.loading && onlineNodes.length === 0
						? "No node is online. Enroll one from Servers and Clusters first."
						: undefined
				}
			>
				{nodes.loading ? (
					<Skeleton className="h-8 w-full" />
				) : nodes.available ? (
					<Select
						placeholder="Select where it runs"
						disabled={disabled || nodes.options.length === 0}
						value={value.nodeId}
						options={nodes.options.map((n) => ({
							value: n.id,
							disabled: n.status !== "online",
							label: n.name,
							hint: (
								<span className="inline-flex items-center gap-1.5">
									<StatusDot tone={NODE_STATUS_TONE[n.status]} size="sm" />
									{n.runtime} · {n.status}
								</span>
							),
						}))}
						onValueChange={(nodeId) => onChange({ nodeId })}
					/>
				) : (
					<Input
						mono
						placeholder="nod_..."
						autoComplete="off"
						value={value.nodeId}
						disabled={disabled}
						onChange={(e) => onChange({ nodeId: e.target.value })}
					/>
				)}
			</Field>
		</div>
	);
}
