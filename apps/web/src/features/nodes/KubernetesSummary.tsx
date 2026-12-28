import { MagnifyingGlass } from "@phosphor-icons/react";
import type { KubernetesSummary as Summary } from "@wcws/shared";
import { useState } from "react";
import { formatBytes } from "@/features/runtime/metrics-model";
import { Badge } from "@/ui/badge";
import { Input } from "@/ui/input";
import { StatusDot, type StatusTone } from "@/ui/status-dot";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { filterRows } from "./cleanup-model";
import { PagedRows } from "./PagedRows";

const PHASE_TONE: Record<string, StatusTone> = {
	Running: "success",
	Succeeded: "muted",
	Pending: "warn",
	Failed: "danger",
	Bound: "success",
	Lost: "danger",
};

const phase = (value: string) => (
	<span className="inline-flex items-center gap-2 text-[13px]">
		<StatusDot tone={PHASE_TONE[value] ?? "muted"} />
		<span className="text-fg">{value}</span>
	</span>
);

const managed = (value: boolean) =>
	value ? (
		<Badge size="sm" tone="accent">
			Berth
		</Badge>
	) : (
		<span className="text-xs text-faint">external</span>
	);

const empty = (what: string, query: string) => (
	<p className="py-10 text-center text-[13px] text-muted">
		{query.trim() === "" ? `No ${what} in this cluster.` : `No ${what} match "${query.trim()}".`}
	</p>
);

const KINDS = [
	{ id: "namespaces", label: "Namespaces" },
	{ id: "pods", label: "Pods" },
	{ id: "pvcs", label: "Volume claims" },
] as const;

/** What a cluster reports instead of engine objects: namespaces, pods and persistent volume claims. */
export function KubernetesSummary({ data }: { data: Summary }) {
	const [kind, setKind] = useState<(typeof KINDS)[number]["id"]>("namespaces");
	const [search, setSearch] = useState("");
	const namespaces = filterRows(data.namespaces, search, (n) => n.name);
	const pods = filterRows(data.pods, search, (p) => `${p.namespace} ${p.name} ${p.phase}`);
	const pvcs = filterRows(
		data.pvcs,
		search,
		(c) => `${c.namespace} ${c.name} ${c.storageClass ?? ""}`,
	);
	return (
		<Tabs value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
			<div className="flex flex-wrap items-end justify-between gap-3">
				<TabsList aria-label="Cluster resources" className="flex-1 border-b-0">
					{KINDS.map((k) => (
						<TabsTrigger key={k.id} value={k.id}>
							{k.label}
							<span className="num text-xs text-faint">{data[k.id].length}</span>
						</TabsTrigger>
					))}
				</TabsList>
				<Input
					aria-label="Search cluster resources"
					placeholder="Search by name or namespace"
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					leading={<MagnifyingGlass className="size-3.5" />}
					wrapperClassName="w-64"
				/>
			</div>
			<div className="border-t" />
			<TabsContent value="namespaces">
				<PagedRows rows={namespaces} empty={empty("namespaces", search)}>
					{(visible) => (
						<Table aria-label="Namespaces">
							<TableHeader>
								<TableRow>
									<TableHead>Namespace</TableHead>
									<TableHead numeric>Pods</TableHead>
									<TableHead numeric>Volume claims</TableHead>
									<TableHead>Origin</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{visible.map((n) => (
									<TableRow key={n.name}>
										<TableCell mono className="font-medium">
											{n.name}
										</TableCell>
										<TableCell mono numeric className="text-muted">
											{n.pods}
										</TableCell>
										<TableCell mono numeric className="text-muted">
											{n.pvcs}
										</TableCell>
										<TableCell>{managed(n.managed)}</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</PagedRows>
			</TabsContent>
			<TabsContent value="pods">
				<PagedRows rows={pods} empty={empty("pods", search)}>
					{(visible) => (
						<Table aria-label="Pods">
							<TableHeader>
								<TableRow>
									<TableHead>Pod</TableHead>
									<TableHead>Phase</TableHead>
									<TableHead numeric>Ready</TableHead>
									<TableHead numeric>Restarts</TableHead>
									<TableHead>Node</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{visible.map((p) => (
									<TableRow key={`${p.namespace}/${p.name}`}>
										<TableCell className="max-w-[24rem]">
											<p className="num truncate font-medium text-fg" title={p.name}>
												{p.name}
											</p>
											<p className="num text-xs text-faint">{p.namespace}</p>
										</TableCell>
										<TableCell>{phase(p.phase)}</TableCell>
										<TableCell mono numeric className="text-muted">
											{p.ready}
										</TableCell>
										<TableCell mono numeric className="text-muted">
											{p.restarts}
										</TableCell>
										<TableCell mono className="text-muted">
											{p.node ?? "-"}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</PagedRows>
			</TabsContent>
			<TabsContent value="pvcs">
				<PagedRows rows={pvcs} empty={empty("volume claims", search)}>
					{(visible) => (
						<Table aria-label="Persistent volume claims">
							<TableHeader>
								<TableRow>
									<TableHead>Claim</TableHead>
									<TableHead>Phase</TableHead>
									<TableHead>Storage class</TableHead>
									<TableHead numeric>Requested</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{visible.map((c) => (
									<TableRow key={`${c.namespace}/${c.name}`}>
										<TableCell className="max-w-[24rem]">
											<p className="num truncate font-medium text-fg" title={c.name}>
												{c.name}
											</p>
											<p className="num text-xs text-faint">{c.namespace}</p>
										</TableCell>
										<TableCell>{phase(c.phase)}</TableCell>
										<TableCell mono className="text-muted">
											{c.storageClass ?? "-"}
										</TableCell>
										<TableCell mono numeric className="text-muted">
											{c.requestedBytes === null ? "-" : formatBytes(c.requestedBytes)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</PagedRows>
			</TabsContent>
			{data.pods.length >= 1000 || data.pvcs.length >= 1000 ? (
				<p className="mt-3 text-xs text-warn">The cluster has more objects than the list holds.</p>
			) : null}
		</Tabs>
	);
}
