import { ArrowsClockwise, PencilSimple } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import {
	MetricsCharts,
	RangeTabs,
	SERIES_QUERY_OPTIONS,
	useSeriesWindow,
} from "@/features/runtime/MetricsCharts";
import { formatBytes } from "@/features/runtime/metrics-model";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { SectionTabList } from "@/ui/section-tabs";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsContent } from "@/ui/tabs";
import { toast } from "@/ui/toast";
import { AgentUpdate } from "./AgentUpdate";
import { NodeCleanup } from "./NodeCleanup";
import { NodeDangerZone } from "./NodeDangerZone";
import { NodeMemoryPromise } from "./NodeMemoryPromise";
import { NodeResources } from "./NodeResources";
import { NodeServices } from "./NodeServices";
import { NodeStatus, RuntimeBadge, ThisServerChip } from "./NodeStatus";
import { capabilityLabel, lastSeenText, nodeFacts, prepareSummary } from "./node-model";

const NODE_TABS = ["overview", "resources", "cleanup"] as const;
type NodeTabId = (typeof NODE_TABS)[number];
const isNodeTab = (value: string | null): value is NodeTabId =>
	NODE_TABS.some((id) => id === value);

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="eyebrow">{label}</dt>
			<dd className="mt-1 truncate text-[13px] text-fg">{children}</dd>
		</div>
	);
}

const Missing = () => <span className="text-faint">Not reported</span>;

function RenameDialog({
	id,
	current,
	open,
	onOpenChange,
}: {
	id: string;
	current: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [name, setName] = useState(current);
	const [error, setError] = useState<string | null>(null);
	const rename = useMutation(trpc.node.rename.mutationOptions());

	async function save() {
		const trimmed = name.trim();
		if (trimmed === "") {
			setError("The name cannot be empty.");
			return;
		}
		try {
			await rename.mutateAsync({ id, name: trimmed });
			void queryClient.invalidateQueries(trpc.node.pathFilter());
			toast.success("Server renamed", { description: trimmed });
			onOpenChange(false);
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) {
					setName(current);
					setError(null);
				}
				onOpenChange(next);
			}}
		>
			<DialogContent
				title="Rename server"
				description="Services keep running; only the display name changes."
				size="sm"
			>
				<form
					onSubmit={(e) => {
						e.preventDefault();
						void save();
					}}
					noValidate
				>
					<Field label="Name" error={error}>
						<Input
							value={name}
							maxLength={64}
							autoFocus
							autoComplete="off"
							onChange={(e) => setName(e.target.value)}
						/>
					</Field>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="ghost">Cancel</Button>
						</DialogClose>
						<Button type="submit" variant="primary" loading={rename.isPending}>
							Save
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function NodeView({ id }: { id: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [rangeId, setRangeId] = useState("1h");
	const [params, setParams] = useSearchParams();
	const requestedTab = params.get("tab");
	const tab: NodeTabId = isNodeTab(requestedTab) ? requestedTab : "overview";
	const range = useSeriesWindow(rangeId);
	const [renaming, setRenaming] = useState(false);

	const query = useQuery({ ...trpc.node.get.queryOptions({ id }), refetchInterval: 8000 });
	const node = query.data;
	const series = useQuery({
		...trpc.metrics.node.series.queryOptions({ nodeId: id, from: range.from, to: range.to }),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
		enabled: node !== undefined,
	});
	const prepare = useMutation(trpc.node.prepare.mutationOptions());
	const refresh = () => void queryClient.invalidateQueries(trpc.node.pathFilter());

	if (query.isError) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<ErrorState
					title="Could not open this server"
					description="It may have been deleted, or it belongs to another organization."
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isRefetching}
					actions={
						<Button asChild variant="outline">
							<Link to="/nodes">All servers</Link>
						</Button>
					}
				/>
			</div>
		);
	}
	if (!node) {
		return (
			<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
				<Skeleton className="h-4 w-56" />
				<Skeleton className="h-9 w-72" />
				<Skeleton className="h-20 w-full" />
				<Skeleton className="h-64 w-full" />
			</div>
		);
	}

	const facts = nodeFacts(node.info);
	const prep = prepareSummary(node.prepare);
	const revoked = node.status === "revoked";
	const canUpdate = can("node:update");

	async function runPrepare() {
		try {
			const result = await prepare.mutateAsync({ id });
			refresh();
			if (result.ok) toast.success("Edge proxy is ready");
			else
				toast.error("Preparing the server failed", {
					description: result.error ?? "See the server page for details.",
				});
		} catch (e) {
			toast.error("Could not prepare the server", { description: apiError(e).message });
		}
	}

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-8">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[{ label: "Servers and Clusters", to: "/nodes" }, { label: node.name }]}
				/>
				<PageHeader
					title={node.name}
					description={
						<span className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
							<NodeStatus status={node.status} />
							<RuntimeBadge runtime={node.runtime} />
							{node.local ? <ThisServerChip /> : null}
							<span title={node.lastSeenAt ? absoluteTime(node.lastSeenAt) : undefined}>
								{lastSeenText(node.lastSeenAt, Date.now())}
							</span>
						</span>
					}
					actions={
						<>
							{canUpdate ? (
								<Button
									variant="outline"
									leadingIcon={<PencilSimple className="size-4" />}
									onClick={() => setRenaming(true)}
								>
									Rename
								</Button>
							) : null}
							{canUpdate && !revoked ? (
								<Button
									variant="outline"
									loading={prepare.isPending}
									disabled={node.status !== "online"}
									leadingIcon={<ArrowsClockwise className="size-4" />}
									onClick={() => void runPrepare()}
								>
									Prepare
								</Button>
							) : null}
						</>
					}
				/>
			</div>

			<Tabs
				value={tab}
				onValueChange={(next) =>
					setParams(next === "overview" ? {} : { tab: next }, { replace: true })
				}
			>
				<SectionTabList label="Server sections" items={NODE_TABS.map((id) => ({ id }))} />
				<TabsContent value="overview" className="flex flex-col gap-8 pt-6">
					<dl className="grid grid-cols-2 gap-x-6 gap-y-5 border-b pb-6 sm:grid-cols-3 lg:grid-cols-6">
						<Fact label="Hostname">{facts.hostname ?? node.hostname ?? <Missing />}</Fact>
						<Fact label="System">
							{facts.os ? `${facts.os}${facts.arch ? `, ${facts.arch}` : ""}` : <Missing />}
						</Fact>
						<Fact label="CPUs">
							{facts.cpus === undefined ? <Missing /> : <span className="num">{facts.cpus}</span>}
						</Fact>
						<Fact label="Memory">
							{facts.memoryMiB === undefined ? (
								<Missing />
							) : (
								<span className="num">{formatBytes(facts.memoryMiB * 1024 * 1024)}</span>
							)}
						</Fact>
						<Fact label={node.runtime === "kubernetes" ? "Kubernetes" : "Docker Engine"}>
							{node.runtime === "kubernetes"
								? (facts.kubernetesVersion ?? facts.runtimeVersion ?? <Missing />)
								: (facts.runtimeVersion ?? <Missing />)}
							{facts.clusterName ? (
								<span className="block truncate text-xs text-muted">{facts.clusterName}</span>
							) : null}
						</Fact>
						<Fact label="Agent">
							{node.agentVersion ? <span className="num">{node.agentVersion}</span> : <Missing />}
						</Fact>
						<Fact label="Certificate expires">
							{node.certExpiresAt ? (
								<span title={absoluteTime(node.certExpiresAt)}>
									{absoluteTime(node.certExpiresAt)}
								</span>
							) : (
								<Missing />
							)}
						</Fact>
						<Fact label="Enrolled">
							<span title={absoluteTime(node.createdAt)}>{relativeTime(node.createdAt)}</span>
						</Fact>
						<Fact label="Services">
							<span className="num">{node.serviceCount}</span>
						</Fact>
					</dl>

					<NodeMemoryPromise nodeId={id} />

					<section aria-label="Preparation" className="flex flex-col gap-3">
						<h2 className="text-[15px] font-medium tracking-tight text-fg">Edge proxy</h2>
						<div
							role={prep.failed ? "alert" : undefined}
							className={
								prep.failed
									? "rounded-lg border border-danger/30 bg-danger-soft/40 px-4 py-3"
									: "rounded-lg border px-4 py-3"
							}
						>
							<p
								className={
									prep.failed ? "num break-words text-[13px] text-danger" : "text-[13px] text-muted"
								}
							>
								{prep.text}
							</p>
							{node.prepare ? (
								<p className="mt-1 text-xs text-faint">
									Last attempt {relativeTime(node.prepare.at)}
								</p>
							) : null}
							{prep.failed && canUpdate && node.status === "online" ? (
								<Button
									className="mt-3"
									size="sm"
									variant="outline"
									loading={prepare.isPending}
									onClick={() => void runPrepare()}
								>
									Try again
								</Button>
							) : null}
						</div>
						<p className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
							Capabilities
							{node.capabilities.length === 0 ? (
								<span className="text-faint">none reported</span>
							) : (
								node.capabilities.map((c) => (
									<Badge key={c} size="sm">
										{capabilityLabel(c)}
									</Badge>
								))
							)}
						</p>
						<AgentUpdate nodeId={node.id} withButton />
					</section>

					<section aria-label="Metrics" className="flex flex-col gap-5">
						<div className="flex flex-wrap items-center justify-between gap-3">
							<h2 className="text-[15px] font-medium tracking-tight text-fg">Metrics</h2>
							<RangeTabs value={rangeId} onChange={setRangeId} />
						</div>
						<MetricsCharts
							hideEmptyNetwork
							series={series.data}
							loading={series.isPending && node.status === "online"}
							error={series.error}
							onRetry={() => void series.refetch()}
							spanMs={range.preset.spanMs}
							emptyLabel={
								node.status === "online"
									? "No samples in this period yet"
									: "The node is not reporting"
							}
						/>
					</section>

					{can("service:read") ? (
						<section aria-label="Services on this node" className="flex flex-col gap-3">
							<h2 className="text-[15px] font-medium tracking-tight text-fg">Services</h2>
							<NodeServices nodeId={id} />
						</section>
					) : null}

					<NodeDangerZone node={node} />
				</TabsContent>
				<TabsContent value="resources" className="pt-6">
					<NodeResources nodeId={id} online={node.status === "online"} />
				</TabsContent>
				<TabsContent value="cleanup" className="pt-6">
					<NodeCleanup node={node} canUpdate={canUpdate && !revoked} />
				</TabsContent>
			</Tabs>

			<RenameDialog id={id} current={node.name} open={renaming} onOpenChange={setRenaming} />
		</div>
	);
}

export function NodePage() {
	const { nodeId = "" } = useParams();
	return (
		<RequirePermission permission="node:read">
			<NodeView key={nodeId} id={nodeId} />
		</RequirePermission>
	);
}
