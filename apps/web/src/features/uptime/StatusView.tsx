import { CheckCircle, Question, Warning, WarningOctagon, Wrench } from "@phosphor-icons/react";
import { STATUS_BAR_DAYS } from "@wcws/shared";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { BarCaption, ToneBadge, UptimeBar } from "./UptimeBar";
import {
	formatLatency,
	formatWhen,
	INCIDENT_STATUS_LABEL,
	INCIDENT_STATUS_TONE,
	PUBLIC_STATE,
	type PublicStatusView,
	type Tone,
} from "./uptime-model";

type PublicIncident = PublicStatusView["incidents"]["active"][number];
type PublicMaintenance = PublicStatusView["maintenance"]["active"][number];

const BANNER: Record<Tone, string> = {
	success: "border-success/30 bg-success-soft text-success",
	warn: "border-warn/30 bg-warn-soft text-warn",
	danger: "border-danger/30 bg-danger-soft text-danger",
	info: "border-info/30 bg-info-soft text-info",
	neutral: "border-line-strong bg-white/[0.03] text-muted",
	accent: "border-accent-line bg-accent-soft text-accent",
};

const BANNER_ICON = {
	operational: CheckCircle,
	degraded: Warning,
	outage: WarningOctagon,
	maintenance: Wrench,
	unknown: Question,
} as const;

function Banner({ overall }: { overall: PublicStatusView["overall"] }) {
	const meta = PUBLIC_STATE[overall.state];
	const Icon = BANNER_ICON[overall.state];
	return (
		<div
			role="status"
			className={cn("flex items-center gap-3 rounded-xl border px-5 py-4", BANNER[meta.tone])}
		>
			<Icon weight="fill" className="size-6 shrink-0" aria-hidden />
			<p className="text-[15px] font-medium leading-snug">{overall.headline}</p>
		</div>
	);
}

function Block({
	title,
	children,
	className,
}: {
	title: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<section className={className}>
			<h2 className="mb-3 text-[13px] font-semibold tracking-tight text-fg">{title}</h2>
			<div className="flex flex-col gap-3">{children}</div>
		</section>
	);
}

function IncidentCard({ incident }: { incident: PublicIncident }) {
	return (
		<article className="rounded-xl border bg-surface-1 px-5 py-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="text-[14px] font-medium text-fg">{incident.title}</h3>
				<ToneBadge tone={INCIDENT_STATUS_TONE[incident.status]}>
					{INCIDENT_STATUS_LABEL[incident.status]}
				</ToneBadge>
			</div>
			<p className="mt-1 text-xs text-muted">
				{incident.impact === "down" ? "Outage" : "Degraded performance"}
				{incident.affected.length > 0 ? `: ${incident.affected.join(", ")}` : ""}
			</p>
			<ol className="mt-3 flex flex-col gap-2.5 border-l pl-4">
				{incident.updates.map((u) => (
					<li key={`${u.at}|${u.status}`} className="text-[13px] leading-relaxed">
						<span className="font-medium text-fg">{INCIDENT_STATUS_LABEL[u.status]}</span>
						<span className="num ml-2 text-xs text-faint">{formatWhen(u.at)}</span>
						<p className="text-muted">{u.message}</p>
					</li>
				))}
			</ol>
			<p className="num mt-3 text-xs text-faint">
				Started {formatWhen(incident.startedAt)}
				{incident.resolvedAt ? `, resolved ${formatWhen(incident.resolvedAt)}` : ""}
			</p>
		</article>
	);
}

function MaintenanceCard({ item }: { item: PublicMaintenance }) {
	return (
		<article className="rounded-xl border border-info/25 bg-surface-1 px-5 py-4">
			<h3 className="text-[14px] font-medium text-fg">{item.title}</h3>
			<p className="num mt-0.5 text-xs text-muted">
				{formatWhen(item.startsAt)} to {formatWhen(item.endsAt)}
			</p>
			{item.message ? <p className="mt-2 text-[13px] text-muted">{item.message}</p> : null}
			{item.affected.length > 0 ? (
				<p className="mt-2 text-xs text-faint">Affects {item.affected.join(", ")}</p>
			) : null}
		</article>
	);
}

/**
 * A status page as the public reads it. The console editor previews with this same component, so what you see
 * while editing is what visitors get. It renders only what the public endpoint returns.
 */
export function StatusView({ view }: { view: PublicStatusView }) {
	const { active, history } = view.incidents;
	const { active: maintenanceNow, upcoming } = view.maintenance;
	const componentCount = view.groups.reduce((n, g) => n + g.components.length, 0);
	return (
		<div className="flex flex-col gap-8">
			<div>
				<h1 className="text-2xl font-semibold tracking-tight text-fg">{view.title}</h1>
				{view.description ? (
					<p className="mt-1.5 max-w-[62ch] text-[14px] leading-relaxed text-muted">
						{view.description}
					</p>
				) : null}
			</div>
			<Banner overall={view.overall} />

			{active.length > 0 ? (
				<Block title="Active incidents">
					{active.map((i) => (
						<IncidentCard key={i.id} incident={i} />
					))}
				</Block>
			) : null}

			{maintenanceNow.length > 0 || upcoming.length > 0 ? (
				<Block title="Maintenance">
					{maintenanceNow.map((m) => (
						<MaintenanceCard key={m.id} item={m} />
					))}
					{upcoming.map((m) => (
						<MaintenanceCard key={m.id} item={m} />
					))}
				</Block>
			) : null}

			{componentCount === 0 ? (
				<p className="rounded-xl border border-dashed px-5 py-8 text-center text-[13px] text-muted">
					No components are shown on this page yet.
				</p>
			) : (
				view.groups.map((group) => (
					<Block key={group.name} title={group.name}>
						<ul className="divide-y rounded-xl border bg-surface-1">
							{group.components.map((c) => (
								<li key={c.name} className="px-5 py-4">
									<div className="flex items-center justify-between gap-3">
										<span className="min-w-0 truncate text-[14px] font-medium text-fg">
											{c.name}
										</span>
										<span className="flex shrink-0 items-center gap-3">
											{c.latencyMs === undefined || c.state === "outage" ? null : (
												<span className="num hidden text-xs text-faint sm:inline">
													{formatLatency(c.latencyMs)}
												</span>
											)}
											<ToneBadge tone={PUBLIC_STATE[c.state].tone}>
												{PUBLIC_STATE[c.state].label}
											</ToneBadge>
										</span>
									</div>
									<UptimeBar packed={c.history} className="mt-3" />
									<BarCaption uptime={c.uptime90} days={STATUS_BAR_DAYS} />
								</li>
							))}
						</ul>
					</Block>
				))
			)}

			<Block title="Recent history">
				{history.length === 0 ? (
					<p className="text-[13px] text-muted">No incidents in this period.</p>
				) : (
					history.map((i) => <IncidentCard key={i.id} incident={i} />)
				)}
			</Block>
		</div>
	);
}
