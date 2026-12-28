import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useDrainPages } from "@/features/services/hooks";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Combobox } from "@/ui/combobox";
import { Field } from "@/ui/field";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { DeploymentsList } from "./DeploymentsList";
import { FILTER_STATUSES, statusFilter } from "./deployment-model";

const ANY = "any";

/** Filter state lives in the URL so a filtered view can be shared or reloaded. */
function useFilterParams() {
	const [params, setParams] = useSearchParams();
	const value = {
		serviceId: params.get("service") ?? ANY,
		projectId: params.get("project") ?? ANY,
		environmentId: params.get("environment") ?? ANY,
		status: params.get("status") ?? ANY,
	};
	const set = (patch: Partial<Record<keyof typeof value, string>>) => {
		const next = new URLSearchParams(params);
		const keys = {
			serviceId: "service",
			projectId: "project",
			environmentId: "environment",
			status: "status",
		} as const;
		for (const [field, v] of Object.entries(patch)) {
			const key = keys[field as keyof typeof keys];
			if (v === undefined || v === ANY || v === "") next.delete(key);
			else next.set(key, v);
		}
		// An environment belongs to one project, so changing the project clears it.
		if (patch.projectId !== undefined) next.delete("environment");
		setParams(next, { replace: true });
	};
	return { value, set, clear: () => setParams({}, { replace: true }) };
}

function DeploymentsView() {
	const trpc = useTRPC();
	const { value, set, clear } = useFilterParams();
	const projects = useInfiniteQuery(
		trpc.project.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(projects);
	const services = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ limit: 200, ...(value.projectId !== ANY ? { projectId: value.projectId } : {}) },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(services);
	const environments = useEnvironmentsOfProject(value.projectId === ANY ? "" : value.projectId);

	const projectOptions = useMemo(
		() => [
			{ value: ANY, label: "All projects" },
			...(projects.data?.pages.flatMap((p) => p.items) ?? []).map((p) => ({
				value: p.id,
				label: p.name,
			})),
		],
		[projects.data],
	);
	const environmentOptions = useMemo(
		() => [
			{ value: ANY, label: "All environments" },
			...environments.items.map((e) => ({ value: e.id, label: e.name })),
		],
		[environments.items],
	);
	const serviceOptions = useMemo(
		() => [
			{ value: ANY, label: "All services" },
			...(services.data?.pages.flatMap((p) => p.items) ?? []).map((s) => ({
				value: s.id,
				label: s.name,
				hint: `${s.projectName} / ${s.environmentName}`,
			})),
		],
		[services.data],
	);

	const filtered = Object.values(value).some((v) => v !== ANY);
	const status = statusFilter(value.status);
	const filters = {
		...(value.serviceId !== ANY ? { serviceId: value.serviceId } : {}),
		...(value.projectId !== ANY ? { projectId: value.projectId } : {}),
		...(value.environmentId !== ANY ? { environmentId: value.environmentId } : {}),
		...(status ? { status } : {}),
	};

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader
				id="deployments"
				level={1}
				description="Every build, rollout and rollback across the organization, newest first."
			/>
			<fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0">
				<legend className="sr-only">Filters</legend>
				<Field label="Project" hideLabel className="w-44">
					<Select
						options={projectOptions}
						value={value.projectId}
						onValueChange={(v) => set({ projectId: v })}
					/>
				</Field>
				<Field label="Environment" hideLabel className="w-44">
					<Select
						options={environmentOptions}
						value={value.environmentId}
						disabled={value.projectId === ANY}
						onValueChange={(v) => set({ environmentId: v })}
					/>
				</Field>
				<Field label="Service" hideLabel className="w-52">
					<Combobox
						options={serviceOptions}
						value={value.serviceId}
						onValueChange={(v) => set({ serviceId: v })}
						placeholder="All services"
						searchPlaceholder="Find a service"
					/>
				</Field>
				<Field label="Status" hideLabel className="w-40">
					<Select
						options={FILTER_STATUSES}
						value={value.status}
						onValueChange={(v) => set({ status: v })}
					/>
				</Field>
				{filtered ? (
					<Button variant="ghost" size="sm" onClick={clear}>
						Clear filters
					</Button>
				) : null}
			</fieldset>
			<DeploymentsList filters={filters} showService filtered={filtered} />
		</div>
	);
}

export function DeploymentsPage() {
	return (
		<RequirePermission permission="deployment:read">
			<DeploymentsView />
		</RequirePermission>
	);
}
