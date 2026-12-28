import { AreaChart } from "@/ui/area-chart";
import { Badge } from "@/ui/badge";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { CodeBlock } from "@/ui/code-block";
import { CopyButton } from "@/ui/copy-button";
import { DeployTimeline } from "@/ui/deploy-timeline";
import { formatStageDuration } from "@/ui/deploy-timeline-model";
import { LogViewer } from "@/ui/log-viewer";
import { Panel, PanelBody, PanelHeader } from "@/ui/panel";
import { Sparkline } from "@/ui/sparkline";
import { Stat } from "@/ui/stat";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { Demo, Section } from "../Section";
import { AREA_DATA, BUILD_LOG, DEPLOYMENT_ROWS, SPARK } from "../sample-data";

const TONE = {
	healthcheck: "accent",
	succeeded: "success",
	rolled_back: "warn",
	failed: "danger",
} as const;

export function Data() {
	return (
		<Section
			id="data"
			title="Data display"
			description="Dense and quiet: hairline rows, mono numerics, sticky headers, no card around every metric."
		>
			<Demo label="Breadcrumbs with environment">
				<Breadcrumbs
					items={[
						{ label: "Projects", to: "/projects" },
						{ label: "storefront", to: "/projects/storefront" },
						{ label: "production", icon: <StatusDot tone="success" live /> },
					]}
				/>
			</Demo>

			<div className="grid grid-cols-2 gap-x-8 gap-y-6 border-y py-6 md:grid-cols-4 md:divide-x md:[&>*:not(:first-child)]:pl-8">
				<Stat
					label="Deploys this week"
					value={128}
					delta={{ value: 12.4, goodWhen: "up" }}
					sparkline={SPARK}
				/>
				<Stat
					label="Median build"
					value={94.2}
					unit="s"
					decimals={1}
					delta={{ value: -8.1, goodWhen: "down" }}
				/>
				<Stat label="Failed rollouts" value={3} delta={{ value: 50, goodWhen: "down" }} />
				<Stat label="Control plane" value="healthy" hint="Last check 12 s ago" />
			</div>
			<Stat label="Loading metric" value={0} loading />

			<Panel>
				<PanelHeader
					title="Node utilisation"
					description="fra-edge-01, last 24 hours"
					actions={<Badge mono>48 samples</Badge>}
				/>
				<PanelBody>
					<AreaChart
						data={AREA_DATA}
						xKey="t"
						series={[
							{ key: "cpu", label: "CPU %", tone: "accent" },
							{ key: "memory", label: "Memory %", tone: "muted" },
						]}
						yFormatter={(v) => `${v}%`}
					/>
				</PanelBody>
			</Panel>
			<div className="grid gap-4 md:grid-cols-2">
				<AreaChart
					data={[]}
					xKey="t"
					series={[{ key: "cpu", label: "CPU" }]}
					height={120}
					emptyLabel="No samples yet"
				/>
				<AreaChart
					data={[]}
					xKey="t"
					series={[{ key: "cpu", label: "CPU" }]}
					height={120}
					loading
				/>
			</div>
			<Demo label="Sparklines">
				{(["accent", "success", "warn", "danger", "muted"] as const).map((t) => (
					<div key={t} className="w-28">
						<Sparkline data={SPARK} tone={t} ariaLabel={`${t} trend`} />
					</div>
				))}
				<div className="w-28">
					<Sparkline data={[]} />
				</div>
			</Demo>

			<Table containerClassName="max-h-72">
				<TableHeader>
					<TableRow>
						<TableHead>Service</TableHead>
						<TableHead>Pipeline</TableHead>
						<TableHead>Node</TableHead>
						<TableHead numeric sort="desc" onSort={() => undefined}>
							Duration
						</TableHead>
						<TableHead numeric>Commit</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{DEPLOYMENT_ROWS.map((r) => (
						<TableRow key={r.id} interactive>
							<TableCell>
								<span className="flex items-center gap-2">
									<StatusDot tone={TONE[r.status]} live={r.status === "healthcheck"} />
									<span className="font-medium">{r.service}</span>
									<Badge size="sm">{r.env}</Badge>
								</span>
							</TableCell>
							<TableCell>
								<DeployTimeline
									size="compact"
									status={r.status}
									failedAt={
										r.status === "failed"
											? "build"
											: r.status === "rolled_back"
												? "healthcheck"
												: undefined
									}
								/>
							</TableCell>
							<TableCell mono className="text-muted">
								{r.node}
							</TableCell>
							<TableCell numeric>{formatStageDuration(r.duration)}</TableCell>
							<TableCell numeric className="text-muted">
								{r.sha}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<TableSkeleton rows={3} columns={4} />

			<Tabs defaultValue="logs">
				<TabsList>
					<TabsTrigger value="logs">Logs</TabsTrigger>
					<TabsTrigger value="config">Config</TabsTrigger>
					<TabsTrigger value="events">Events</TabsTrigger>
				</TabsList>
				<TabsContent value="logs">
					<div className="h-80 overflow-hidden rounded-lg border">
						<LogViewer lines={BUILD_LOG} height="100%" label="Build log for dpl_8fK2x" />
					</div>
				</TabsContent>
				<TabsContent value="config">
					<CodeBlock
						title="storefront-api.json"
						language="json"
						lineNumbers
						code={JSON.stringify(
							{
								name: "storefront-api",
								replicas: 3,
								strategy: { type: "rolling", autoRollback: true },
								health: { path: "/healthz", intervalSec: 10 },
							},
							null,
							2,
						)}
					/>
				</TabsContent>
				<TabsContent value="events">
					<p className="text-[13px] text-muted">
						Tabs keep a sliding accent underline (shared layout animation).
					</p>
				</TabsContent>
			</Tabs>
			<Demo label="Code and copy">
				<div className="w-full max-w-xl">
					<CodeBlock
						language="bash"
						code={"wcws agent enroll \\\n  --token wcws_join_v1.eyJnYXRld2F5Ijoi..."}
					/>
				</div>
				<span className="flex items-center gap-1 text-xs text-muted">
					Token <span className="num text-fg">wcws_join_v1.eyJn...</span>
					<CopyButton value="wcws_join_v1.eyJn" />
				</span>
			</Demo>
		</Section>
	);
}
