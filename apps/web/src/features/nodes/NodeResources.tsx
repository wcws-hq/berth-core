import { ArrowClockwise, Database, MagnifyingGlass, PlugsConnected } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { NodeResources as Resources } from "@wcws/shared";
import { useState } from "react";
import { formatBytes } from "@/features/runtime/metrics-model";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { StatusDot, type StatusTone } from "@/ui/status-dot";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { filterRows } from "./cleanup-model";
import { DiskUsageBars } from "./DiskUsageBars";
import { KubernetesSummary } from "./KubernetesSummary";
import { PagedRows } from "./PagedRows";

const STATE_TONE: Record<string, StatusTone> = {
	running: "success",
	restarting: "warn",
	paused: "warn",
	created: "muted",
	exited: "muted",
	dead: "danger",
};

const managedBadge = (managed: boolean) =>
	managed ? (
		<Badge size="sm" tone="accent">
			Berth
		</Badge>
	) : (
		<span className="text-xs text-faint">external</span>
	);

const shortId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);

function NoMatches({ what, query }: { what: string; query: string }) {
	return (
		<p className="py-10 text-center text-[13px] text-muted">
			{query.trim() === "" ? `No ${what} on this server.` : `No ${what} match "${query.trim()}".`}
		</p>
	);
}

function ContainersTable({ data, query }: { data: Resources["containers"]; query: string }) {
	const rows = filterRows(data, query, (c) =>
		[c.name, c.image, c.state, c.workload?.name, c.workload?.project, c.workload?.environment]
			.filter(Boolean)
			.join(" "),
	);
	return (
		<PagedRows rows={rows} empty={<NoMatches what="containers" query={query} />}>
			{(visible) => (
				<Table aria-label="Containers">
					<TableHeader>
						<TableRow>
							<TableHead>Container</TableHead>
							<TableHead>Image</TableHead>
							<TableHead>State</TableHead>
							<TableHead>Service</TableHead>
							<TableHead numeric>CPU</TableHead>
							<TableHead numeric>Memory</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((c) => (
							<TableRow key={c.id}>
								<TableCell className="max-w-[16rem]">
									<p className="num truncate font-medium text-fg" title={c.name}>
										{c.name}
									</p>
									<p className="num text-xs text-faint">{shortId(c.id)}</p>
								</TableCell>
								<TableCell mono className="max-w-[18rem] truncate text-muted" title={c.image}>
									{c.image}
								</TableCell>
								<TableCell>
									<span className="inline-flex items-center gap-2 text-[13px]">
										<StatusDot tone={STATE_TONE[c.state] ?? "muted"} />
										<span className="text-fg capitalize">{c.state}</span>
									</span>
									<p className="max-w-[14rem] truncate text-xs text-faint" title={c.status}>
										{c.status}
									</p>
								</TableCell>
								<TableCell>
									{c.workload ? (
										<span className="text-[13px] text-fg">
											{c.workload.name}
											<span className="block text-xs text-faint">
												{c.workload.project}/{c.workload.environment}
											</span>
										</span>
									) : (
										managedBadge(c.managed)
									)}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{c.cpuMillis === null ? "-" : `${Math.round(c.cpuMillis)} m`}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{c.memoryMiB === null ? "-" : formatBytes(c.memoryMiB * 1024 * 1024)}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</PagedRows>
	);
}

function ImagesTable({ data, query }: { data: Resources["images"]; query: string }) {
	const rows = filterRows(data, query, (i) => `${i.tags.join(" ")} ${i.id}`);
	return (
		<PagedRows rows={rows} empty={<NoMatches what="images" query={query} />}>
			{(visible) => (
				<Table aria-label="Images">
					<TableHeader>
						<TableRow>
							<TableHead>Image</TableHead>
							<TableHead numeric>Size</TableHead>
							<TableHead>Use</TableHead>
							<TableHead>Origin</TableHead>
							<TableHead>Created</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((i) => (
							<TableRow key={i.id}>
								<TableCell className="max-w-[24rem]">
									<p className="num truncate font-medium text-fg" title={i.tags.join(", ") || i.id}>
										{i.tags[0] ?? "untagged"}
										{i.tags.length > 1 ? (
											<span className="text-xs font-normal text-faint"> +{i.tags.length - 1}</span>
										) : null}
									</p>
									<p className="num text-xs text-faint">{shortId(i.id)}</p>
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{formatBytes(i.sizeBytes)}
								</TableCell>
								<TableCell>
									<span className="flex gap-1">
										{i.inUse ? (
											<Badge size="sm" tone="success">
												in use
											</Badge>
										) : (
											<Badge size="sm">unused</Badge>
										)}
										{i.dangling ? (
											<Badge size="sm" tone="warn">
												dangling
											</Badge>
										) : null}
									</span>
								</TableCell>
								<TableCell>{managedBadge(i.managed)}</TableCell>
								<TableCell mono className="text-muted">
									{i.createdAt ? relativeTime(i.createdAt) : "-"}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</PagedRows>
	);
}

function VolumesTable({ data, query }: { data: Resources["volumes"]; query: string }) {
	const rows = filterRows(data, query, (v) => `${v.name} ${v.workloadId ?? ""}`);
	return (
		<PagedRows rows={rows} empty={<NoMatches what="volumes" query={query} />}>
			{(visible) => (
				<Table aria-label="Volumes">
					<TableHeader>
						<TableRow>
							<TableHead>Volume</TableHead>
							<TableHead numeric>Size</TableHead>
							<TableHead>Use</TableHead>
							<TableHead>Origin</TableHead>
							<TableHead>Created</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((v) => (
							<TableRow key={v.name}>
								<TableCell mono className="max-w-[24rem] truncate font-medium" title={v.name}>
									{v.name}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{v.sizeBytes === null ? "-" : formatBytes(v.sizeBytes)}
								</TableCell>
								<TableCell>
									{v.inUse ? (
										<Badge size="sm" tone="success">
											in use
										</Badge>
									) : (
										<Badge size="sm">unused</Badge>
									)}
								</TableCell>
								<TableCell>{managedBadge(v.managed)}</TableCell>
								<TableCell mono className="text-muted">
									{v.createdAt ? relativeTime(v.createdAt) : "-"}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</PagedRows>
	);
}

function NetworksTable({ data, query }: { data: Resources["networks"]; query: string }) {
	const rows = filterRows(data, query, (n) => `${n.name} ${n.driver} ${n.scope}`);
	return (
		<PagedRows rows={rows} empty={<NoMatches what="networks" query={query} />}>
			{(visible) => (
				<Table aria-label="Networks">
					<TableHeader>
						<TableRow>
							<TableHead>Network</TableHead>
							<TableHead>Driver</TableHead>
							<TableHead>Scope</TableHead>
							<TableHead numeric>Containers</TableHead>
							<TableHead>Origin</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((n) => (
							<TableRow key={n.id}>
								<TableCell className="max-w-[20rem]">
									<p className="num truncate font-medium text-fg" title={n.name}>
										{n.name}
									</p>
									<p className="num text-xs text-faint">{shortId(n.id)}</p>
								</TableCell>
								<TableCell mono className="text-muted">
									{n.driver}
								</TableCell>
								<TableCell mono className="text-muted">
									{n.scope}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{n.containers}
								</TableCell>
								<TableCell>{managedBadge(n.managed)}</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
		</PagedRows>
	);
}

const KINDS = [
	{ id: "containers", label: "Containers" },
	{ id: "images", label: "Images" },
	{ id: "volumes", label: "Volumes" },
	{ id: "networks", label: "Networks" },
] as const;

function EngineResources({ data }: { data: Resources }) {
	const [kind, setKind] = useState<(typeof KINDS)[number]["id"]>("containers");
	const [search, setSearch] = useState("");
	return (
		<div className="flex flex-col gap-8">
			{data.disk ? <DiskUsageBars disk={data.disk} /> : null}
			<Tabs value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
				<div className="flex flex-wrap items-end justify-between gap-3">
					<TabsList aria-label="Resource kinds" className="flex-1 border-b-0">
						{KINDS.map((k) => (
							<TabsTrigger key={k.id} value={k.id}>
								{k.label}
								<span className="num text-xs text-faint">{data[k.id].length}</span>
							</TabsTrigger>
						))}
					</TabsList>
					<Input
						aria-label="Search resources"
						placeholder="Search by name or image"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						leading={<MagnifyingGlass className="size-3.5" />}
						wrapperClassName="w-64"
					/>
				</div>
				<div className="border-t" />
				<TabsContent value="containers">
					<ContainersTable data={data.containers} query={search} />
				</TabsContent>
				<TabsContent value="images">
					<ImagesTable data={data.images} query={search} />
				</TabsContent>
				<TabsContent value="volumes">
					<VolumesTable data={data.volumes} query={search} />
				</TabsContent>
				<TabsContent value="networks">
					<NetworksTable data={data.networks} query={search} />
				</TabsContent>
			</Tabs>
			{data.truncated ? (
				<p className="text-xs text-warn">
					This server has more objects than the list holds. The first 1000 of each kind are shown.
				</p>
			) : null}
		</div>
	);
}

/** Containers, images, volumes and networks of one server, or the namespaces, pods and claims of a cluster. */
export function NodeResources({ nodeId, online }: { nodeId: string; online: boolean }) {
	const trpc = useTRPC();
	const query = useQuery({
		...trpc.node.resources.queryOptions({ id: nodeId }),
		enabled: online,
		staleTime: 30_000,
		retry: false,
	});

	if (!online) {
		return (
			<EmptyState
				variant="inline"
				icon={PlugsConnected}
				title="The server is not connected"
				description="Resources are read from the agent on the server. They show here once it reports in again."
			/>
		);
	}
	if (query.isPending) {
		return (
			<div aria-busy="true" className="flex flex-col gap-8">
				<TableSkeleton rows={2} columns={4} />
				<TableSkeleton rows={6} columns={6} />
			</div>
		);
	}
	if (query.isError) {
		return (
			<ErrorState
				title="Could not read the resources"
				description={apiError(query.error).message}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const data = query.data;
	return (
		<div className="flex flex-col gap-6">
			<div className="flex items-center justify-between gap-3">
				<p className="text-xs text-faint">
					Read from the agent {relativeTime(new Date(query.dataUpdatedAt).toISOString())}.
				</p>
				<Button
					size="sm"
					variant="outline"
					loading={query.isFetching}
					leadingIcon={<ArrowClockwise className="size-3.5" />}
					onClick={() => void query.refetch()}
				>
					Refresh
				</Button>
			</div>
			{data.kubernetes ? (
				<KubernetesSummary data={data.kubernetes} />
			) : data.runtime === "kubernetes" ? (
				<EmptyState
					variant="inline"
					icon={Database}
					title="No summary reported"
					description="The cluster agent did not return namespaces or pods."
				/>
			) : (
				<EngineResources data={data} />
			)}
		</div>
	);
}
