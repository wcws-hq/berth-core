import { ArrowSquareOut } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useCan } from "@/features/org/use-me";
import { liveState } from "@/features/runtime/service-status-model";
import { useServiceStatus } from "@/features/runtime/use-service-status";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { ActivityFeed } from "@/ui/activity-feed";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { type SectionKey, type SectionTone, sectionMeta } from "@/ui/section-map";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot, type StatusTone } from "@/ui/status-dot";
import { absoluteTime, relativeTime, sourceLabel } from "../format";
import { ImageScanPanel } from "../image-scan";
import { ImageUpdatePanel } from "../image-update";
import { NODE_STATUS_TONE, nodeLabel } from "../nodes";
import { ScalingStatus } from "../ScalingPanels";
import type { ServiceTabContext } from "../service-context";

/** The colour family of the status strip for each state tone. */
const STATE_TONE: Record<StatusTone, SectionTone> = {
	success: "overview",
	accent: "overview",
	warn: "environment",
	danger: "danger",
	info: "configuration",
	muted: "logs",
};

function Cell({
	label,
	sub,
	className,
	children,
}: {
	label: string;
	sub?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<div className={cn("relative min-w-0 bg-bg px-4 py-3", className)}>
			<dt className="eyebrow">{label}</dt>
			<dd className="mt-1 truncate text-[13px] text-fg">{children}</dd>
			{sub ? <p className="mt-0.5 truncate text-xs text-muted">{sub}</p> : null}
		</div>
	);
}

/** State, revision, replicas and node at a glance; the state cell carries the colour. */
function StatusStrip({ ctx }: { ctx: ServiceTabContext }) {
	const { service, nodes } = ctx;
	const status = useServiceStatus(service.id);
	const state = status.data
		? liveState(status.data)
		: {
				label: service.desiredState === "running" ? "Running" : "Stopped",
				detail: null,
				tone: service.desiredState === "running" ? ("success" as const) : ("muted" as const),
				live: false,
			};
	const runtime = status.data?.runtime ?? null;
	const node = service.nodeId ? nodes.options.find((n) => n.id === service.nodeId) : undefined;
	return (
		<section
			aria-label="Service status"
			data-tone={STATE_TONE[state.tone]}
			className="overflow-hidden rounded-xl border border-sec-line"
		>
			<dl className="grid grid-cols-2 gap-px bg-sec-line/40 sm:grid-cols-4 lg:grid-cols-[1.5fr_repeat(4,minmax(0,1fr))]">
				<div className="relative col-span-2 min-w-0 bg-bg px-4 py-3 sm:col-span-4 lg:col-span-1">
					<span aria-hidden className="absolute inset-0 bg-sec-bg" />
					<dt className="eyebrow relative text-sec-fg/80">State</dt>
					<dd className="relative mt-1 flex items-center gap-2 text-[15px] font-semibold tracking-tight text-sec-fg">
						<StatusDot tone={state.tone} live={state.live} label={state.label} />
						{state.label}
					</dd>
					<p className="relative mt-0.5 truncate text-xs text-muted">
						{state.detail ?? `Desired: ${service.desiredState}`}
					</p>
				</div>
				<Cell label="Revision" sub={service.autoDeploy ? "Auto deploy on" : "Auto deploy off"}>
					{service.currentRevision === null ? (
						<span className="text-faint">None</span>
					) : (
						<span className="num">#{service.currentRevision}</span>
					)}
				</Cell>
				<Cell
					label="Replicas"
					sub={runtime ? `${runtime.readyReplicas} ready of ${runtime.desiredReplicas}` : "Desired"}
				>
					<span className="num">
						{runtime
							? `${runtime.readyReplicas}/${runtime.desiredReplicas}`
							: service.spec.replicas}
					</span>
				</Cell>
				<Cell
					label="Node"
					sub={
						node ? (
							<span className="inline-flex items-center gap-1.5">
								<StatusDot tone={NODE_STATUS_TONE[node.status]} size="sm" />
								<span className="capitalize">{node.status}</span>
							</span>
						) : null
					}
				>
					{service.nodeId ? nodeLabel(nodes, service.nodeId) : "Unassigned"}
				</Cell>
				<Cell
					label="Updated"
					sub={
						<span title={absoluteTime(service.createdAt)}>
							Created {relativeTime(service.createdAt)}
						</span>
					}
				>
					<span title={absoluteTime(service.updatedAt)}>{relativeTime(service.updatedAt)}</span>
				</Cell>
			</dl>
		</section>
	);
}

function SpecGroup({
	label,
	tone,
	children,
}: {
	label: string;
	tone: SectionTone;
	children: ReactNode;
}) {
	return (
		<section aria-label={label} data-tone={tone}>
			<div className="flex items-center gap-3">
				<span aria-hidden className="size-1.5 rounded-full bg-sec" />
				<h3 className="font-mono text-[11px] leading-4 tracking-[0.08em] text-sec-fg uppercase">
					{label}
				</h3>
				<span aria-hidden className="h-px flex-1 bg-linear-to-r from-sec-line to-transparent" />
			</div>
			<dl className="mt-1 divide-y divide-line-faint">{children}</dl>
		</section>
	);
}

function Row({ id, label, children }: { id: SectionKey; label: string; children: ReactNode }) {
	const { icon: IconComponent, tone } = sectionMeta(id);
	return (
		<div data-tone={tone} className="grid gap-1 py-3 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-6">
			<dt className="flex items-center gap-2 text-[13px] text-muted">
				<IconComponent aria-hidden weight="duotone" className="size-3.5 shrink-0 text-sec" />
				{label}
			</dt>
			<dd className="min-w-0 text-[13px] text-fg">{children}</dd>
		</div>
	);
}

const mono = (text: string) => <span className="num break-all">{text}</span>;

export function OverviewTab({ ctx }: { ctx: ServiceTabContext }) {
	const { service } = ctx;
	const spec = service.spec;
	const can = useCan();
	const trpc = useTRPC();
	const revisions = useQuery(
		trpc.service.revisions.queryOptions({ serviceId: service.id, limit: 6 }),
	);

	const source = sourceLabel(spec.source);
	const build =
		spec.source.type === "git" || spec.source.type === "upload"
			? spec.source.build.type === "dockerfile"
				? `Dockerfile at ${spec.source.build.dockerfilePath}`
				: spec.source.build.type === "static"
					? `Static site from ${spec.source.build.publishDir}`
					: "Nixpacks"
			: null;
	const health = spec.health
		? spec.health.type === "http"
			? `HTTP ${spec.health.path} on port ${spec.health.port}`
			: spec.health.type === "tcp"
				? `TCP port ${spec.health.port}`
				: `Command ${spec.health.command.join(" ")}`
		: null;

	return (
		<div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_22rem]">
			<div className="flex min-w-0 flex-col gap-7">
				<SectionHeader
					id="overview"
					actions={
						ctx.readOnly ? null : (
							<Button variant="tint" size="sm" onClick={() => ctx.openTab("configuration")}>
								Edit configuration
							</Button>
						)
					}
				/>
				<StatusStrip ctx={ctx} />
				<ImageUpdatePanel
					serviceId={service.id}
					serviceName={service.name}
					kind="service"
					update={service.imageUpdate}
				/>
				<ImageScanPanel serviceId={service.id} scan={service.imageScan} />

				<SpecGroup label="Build and run" tone="configuration">
					<Row id="source" label="Source">
						{mono(source)}
						{build ? <span className="ml-2 text-muted">{build}</span> : null}
					</Row>
					{spec.command || spec.args ? (
						<Row id="terminal" label="Command">
							{mono([...(spec.command ?? []), ...(spec.args ?? [])].join(" "))}
						</Row>
					) : null}
					<Row id="triggers" label="Auto deploy">
						{service.autoDeploy ? "On" : "Off"}
					</Row>
				</SpecGroup>

				<SpecGroup label="Networking" tone="network">
					<Row id="publishedPorts" label="Exposure">
						<span className="capitalize">{spec.exposure}</span>
					</Row>
					<Row id="ports" label="Ports">
						{spec.ports.length === 0 ? (
							<span className="text-faint">None exposed</span>
						) : (
							<span className="flex flex-wrap gap-1.5">
								{spec.ports.map((p) => (
									<Badge key={`${p.container}/${p.protocol}`} mono>
										{p.container}/{p.protocol}
									</Badge>
								))}
							</span>
						)}
					</Row>
					<Row id="domains" label="Domains">
						{spec.domains.length === 0 ? (
							<span className="text-faint">None</span>
						) : (
							<ul className="flex flex-col gap-1">
								{spec.domains.map((d) => (
									<li key={`${d.host}${d.path}`} className="flex flex-wrap items-center gap-2">
										<a
											href={`${d.https ? "https" : "http"}://${d.host}${d.path}`}
											target="_blank"
											rel="noreferrer noopener"
											className="num inline-flex items-center gap-1 rounded-xs text-fg underline-offset-4 hover:underline focus-ring"
										>
											{d.host}
											{d.path === "/" ? "" : d.path}
											<ArrowSquareOut aria-hidden className="size-3 text-faint" />
										</a>
										<span className="text-xs text-muted">
											port <span className="num">{d.port}</span>, {d.https ? "HTTPS" : "HTTP"}
										</span>
									</li>
								))}
							</ul>
						)}
					</Row>
				</SpecGroup>

				<SpecGroup label="Runtime" tone="environment">
					<Row id="resources" label="Resources">
						<span className="num">
							{spec.resources.cpuMillis / 1000} vCPU, {spec.resources.memoryMiB} MiB
						</span>
						<span className="ml-2 text-muted">per replica</span>
					</Row>
					<Row id="health" label="Health check">
						{health ? (
							mono(health)
						) : (
							<span className="text-faint">None (running for 5 seconds)</span>
						)}
					</Row>
					{spec.scaling ? (
						<Row id="scaling" label="Scaling">
							<ScalingStatus serviceId={service.id} mayDeploy={can("service:deploy")} />
						</Row>
					) : null}
					<Row id="strategy" label="Strategy">
						<span className="capitalize">{spec.strategy.type}</span>
						<span className="ml-2 text-muted">
							{spec.strategy.autoRollback ? "rolls back automatically" : "no automatic rollback"}
						</span>
					</Row>
					<Row id="volumes" label="Volumes">
						{spec.volumes.length === 0 ? (
							<span className="text-faint">None</span>
						) : (
							<ul className="flex flex-col gap-1">
								{spec.volumes.map((v) => (
									<li key={v.name} className="num">
										{v.name} at {v.mountPath}
										<span className="ml-2 text-muted">{v.sizeGiB} GiB</span>
									</li>
								))}
							</ul>
						)}
					</Row>
					<Row id="environment" label="Environment">
						<span className="num">{Object.keys(spec.env).length}</span> variable
						{Object.keys(spec.env).length === 1 ? "" : "s"},{" "}
						<span className="num">{spec.secretEnv.length}</span> secret
						{spec.secretEnv.length === 1 ? "" : "s"}
						{(spec.databaseLinks ?? []).length > 0 ? (
							<span className="ml-2 text-muted">
								linked to{" "}
								{[...new Set((spec.databaseLinks ?? []).map((l) => l.service))].join(", ")}
							</span>
						) : null}
					</Row>
				</SpecGroup>

				<SpecGroup label="Safety" tone="security">
					<Row id="security" label="Security">
						<span className="capitalize">{spec.security.profile}</span>
						<span className="num ml-2 text-muted">
							uid {spec.security.runAsUser}, gid {spec.security.runAsGroup}
							{spec.security.readOnlyRootFilesystem ? ", read-only root" : ""}
						</span>
					</Row>
				</SpecGroup>
			</div>

			<aside aria-label="Recent revisions" className="flex min-w-0 flex-col gap-4">
				<SectionHeader
					id="revisions"
					description={null}
					actions={
						<Button variant="tint" size="sm" onClick={() => ctx.openTab("revisions")}>
							View all
						</Button>
					}
				/>
				{revisions.isPending ? (
					<div className="flex flex-col gap-2" aria-busy="true">
						{["a", "b", "c"].map((k) => (
							<Skeleton key={k} className="h-9 w-full" />
						))}
					</div>
				) : revisions.isError ? (
					<ErrorState
						title="Could not load revisions"
						error={revisions.error}
						onRetry={() => void revisions.refetch()}
						retrying={revisions.isRefetching}
					/>
				) : revisions.data.items.length === 0 ? (
					<p className="rounded-lg border border-dashed border-line-strong px-4 py-5 text-[13px] text-muted">
						No revisions yet.
					</p>
				) : (
					<ActivityFeed
						maxHeight={380}
						onSelect={() => ctx.openTab("revisions")}
						items={revisions.data.items.map((r) => ({
							id: r.id,
							title: (
								<span className="flex items-center gap-2">
									<span className="num">#{r.number}</span>
									<span className="truncate">{r.note || "Updated"}</span>
								</span>
							),
							detail: `by ${ctx.memberName(r.createdBy)}`,
							time: relativeTime(r.createdAt),
							tone: r.id === service.currentRevisionId ? ("accent" as const) : ("muted" as const),
						}))}
					/>
				)}
			</aside>
		</div>
	);
}
