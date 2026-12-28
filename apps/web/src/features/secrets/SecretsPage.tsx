import { LockKey, Stack } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "@/features/org/use-me";
import { useDrainPages } from "@/features/services/hooks";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Combobox } from "@/ui/combobox";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/ui/tabs";
import { SecretsPanel } from "./SecretsPanel";

/**
 * Secrets belong to an environment, so the page picks a project and an environment first.
 * The selection lives in the URL (`?project=...&env=...`) so a link opens the same list.
 */
export function SecretsPage() {
	const trpc = useTRPC();
	const can = useCan();
	const [params, setParams] = useSearchParams();

	const projectQuery = useInfiniteQuery(
		trpc.project.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(projectQuery);
	const projects = projectQuery.data?.pages.flatMap((p) => p.items) ?? [];
	const project = projects.find((p) => p.id === params.get("project")) ?? projects[0];

	const envQuery = useEnvironmentsOfProject(project?.id ?? "");
	const environments = envQuery.items;
	const environment = environments.find((e) => e.id === params.get("env")) ?? environments[0];

	function select(next: { project?: string; env?: string }) {
		const copy = new URLSearchParams(params);
		if (next.project !== undefined) {
			copy.set("project", next.project);
			copy.delete("env");
		}
		if (next.env !== undefined) copy.set("env", next.env);
		setParams(copy, { replace: true });
	}

	let body: ReactNode;
	if (can.loaded && !can("secret:read")) {
		body = (
			<EmptyState
				icon={LockKey}
				tone="environment"
				title="You cannot view secrets"
				description="Listing secrets needs the secret:read permission. Ask an organization admin to add it to your role."
			/>
		);
	} else if (projectQuery.isPending) {
		body = <Skeleton className="h-48 w-full" />;
	} else if (projectQuery.isError) {
		body = (
			<ErrorState
				title="Could not load projects"
				error={projectQuery.error}
				onRetry={() => void projectQuery.refetch()}
				retrying={projectQuery.isRefetching}
			/>
		);
	} else if (!project) {
		body = (
			<EmptyState
				icon={Stack}
				tone="environment"
				title="Secrets live inside environments"
				description="Create a project and an environment first, then add the passwords, tokens and keys its services need."
				actions={
					<Button asChild variant="tint">
						<Link to="/projects">Go to projects</Link>
					</Button>
				}
			/>
		);
	} else if (envQuery.isPending) {
		body = <Skeleton className="h-48 w-full" />;
	} else if (!environment) {
		body = (
			<EmptyState
				icon={LockKey}
				tone="environment"
				title={`${project.name} has no environments`}
				description="Secrets are stored per environment. Add an environment to the project, then come back."
				actions={
					<Button asChild variant="tint">
						<Link to={`/projects/${project.id}`}>Open project</Link>
					</Button>
				}
			/>
		);
	} else {
		body = <SecretsPanel environmentId={environment.id} environmentName={environment.name} />;
	}

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader
				id="secrets"
				level={1}
				description="Encrypted values that services receive as environment variables, one set per environment."
			/>
			{projects.length > 0 ? (
				<div className="flex flex-col gap-4">
					<div className="w-full sm:w-72">
						<Field label="Project">
							<Combobox
								options={projects.map((p) => ({ value: p.id, label: p.name, hint: p.slug }))}
								value={project?.id ?? ""}
								searchPlaceholder="Search projects"
								onValueChange={(id) => select({ project: id })}
							/>
						</Field>
					</div>
					{environments.length > 0 && environment ? (
						<Tabs value={environment.id} onValueChange={(id) => select({ env: id })}>
							<TabsList aria-label="Environments">
								{environments.map((e) => (
									<TabsTrigger key={e.id} value={e.id}>
										{e.name}
									</TabsTrigger>
								))}
							</TabsList>
						</Tabs>
					) : null}
				</div>
			) : null}
			{body}
		</div>
	);
}
