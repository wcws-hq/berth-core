import { Boat } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { NodeResources } from "@/features/nodes/NodeResources";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { toast } from "@/ui/toast";
import { availableActions, type DockerAction, managedRows } from "./docker-model";

const ACTION_LABEL: Record<DockerAction, string> = {
	restart: "Restart",
	stop: "Stop",
	start: "Start",
};

function ManagedContainers({ nodeId, enabled }: { nodeId: string; enabled: boolean }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const resources = useQuery({
		...trpc.node.resources.queryOptions({ id: nodeId }),
		enabled,
		staleTime: 30_000,
		retry: false,
	});
	const services = useQuery({ ...trpc.service.list.queryOptions({ limit: 200 }), enabled });
	const restart = useMutation(trpc.service.restart.mutationOptions());
	const stop = useMutation(trpc.service.stop.mutationOptions());
	const start = useMutation(trpc.service.start.mutationOptions());
	const projectOf = useMemo(
		() => new Map((services.data?.items ?? []).map((s) => [s.id, s.projectId])),
		[services.data],
	);
	const rows = useMemo(
		() => managedRows(resources.data?.containers ?? [], projectOf),
		[resources.data, projectOf],
	);
	if (rows.length === 0) return null;
	const mayAct = can("service:deploy");

	async function run(action: DockerAction, id: string) {
		try {
			if (action === "restart") await restart.mutateAsync({ id });
			else if (action === "stop") await stop.mutateAsync({ id });
			else await start.mutateAsync({ id });
			toast.success(`${ACTION_LABEL[action]} requested`);
			void queryClient.invalidateQueries(trpc.node.resources.pathFilter());
		} catch (e) {
			toast.error(`Could not ${action} the service`, { description: apiError(e).message });
		}
	}

	return (
		<section aria-label="Managed containers" className="flex flex-col gap-2">
			<h3 className="text-[13px] font-medium text-fg">Managed by Berth</h3>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Service</TableHead>
						<TableHead>Project</TableHead>
						<TableHead numeric>Running</TableHead>
						<TableHead numeric>Actions</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((r) => (
						<TableRow key={r.serviceId}>
							<TableCell>
								{r.projectId ? (
									<Link
										className="hover:underline"
										to={`/projects/${r.projectId}/services/${r.serviceId}`}
									>
										{r.name}
									</Link>
								) : (
									r.name
								)}
							</TableCell>
							<TableCell className="text-muted">
								{r.project} / {r.environment}
							</TableCell>
							<TableCell numeric className="num">
								{r.running} of {r.containers}
							</TableCell>
							<TableCell numeric>
								<div className="flex justify-end gap-1.5">
									{availableActions(r).map((a) => (
										<Button
											key={a}
											size="sm"
											variant="outline"
											disabled={!mayAct}
											title={mayAct ? undefined : "You need permission to deploy services"}
											onClick={() => void run(a, r.serviceId)}
										>
											{ACTION_LABEL[a]}
										</Button>
									))}
								</div>
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<p className="text-xs text-faint">
				Other containers on the server are not managed by Berth and are shown read-only below.
			</p>
		</section>
	);
}

/** `/docker`: containers, images, volumes and networks of one server (a namespace and pod summary for clusters). */
export function DockerPage() {
	const trpc = useTRPC();
	const nodes = useQuery(trpc.node.list.queryOptions({ limit: 100 }));
	const [picked, setPicked] = useState<string | null>(null);
	const items = (nodes.data?.items ?? []).filter((n) => n.status !== "revoked");
	const current =
		items.find((n) => n.id === picked) ?? items.find((n) => n.status === "online") ?? items[0];

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader
				id="docker"
				level={1}
				actions={
					current ? (
						<div className="flex items-center gap-2">
							<Select
								size="sm"
								className="w-60"
								options={items.map((n) => ({
									value: n.id,
									label: n.name,
									hint: n.runtime === "kubernetes" ? "cluster" : n.status,
								}))}
								value={current.id}
								onValueChange={setPicked}
							/>
							<Button asChild size="sm" variant="outline">
								<Link to={`/nodes/${current.id}?tab=cleanup`}>Disk cleanup</Link>
							</Button>
						</div>
					) : null
				}
			/>
			{nodes.isSuccess && !current ? (
				<EmptyState
					icon={Boat}
					title="No Docker servers or clusters"
					description="Connect a server to see its containers, images, volumes and networks here."
					actions={
						<Link className="text-accent underline" to="/nodes">
							Servers and Clusters
						</Link>
					}
				/>
			) : current ? (
				<>
					{current.runtime === "docker" ? (
						<ManagedContainers
							key={current.id}
							nodeId={current.id}
							enabled={current.status === "online"}
						/>
					) : null}
					<NodeResources
						key={current.id}
						nodeId={current.id}
						online={current.status === "online"}
					/>
				</>
			) : null}
		</div>
	);
}
