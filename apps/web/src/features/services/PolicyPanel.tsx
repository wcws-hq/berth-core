import { CheckCircle, Warning, WarningOctagon } from "@phosphor-icons/react";
import { cn } from "@/lib/cn";
import { CodeBlock } from "@/ui/code-block";
import { sectionMeta } from "@/ui/section-map";
import { StatusDot } from "@/ui/status-dot";
import { ProgressText } from "@/ui/text-motion";
import { errorsOnly, type FieldIssue } from "./issues";
import { type SectionId, sectionForPath } from "./sections/registry";
import type { BuildResult } from "./spec-form";
import { toYaml } from "./spec-yaml";
import type { PolicyStatus } from "./use-preflight";

const STATUS_COPY: Record<PolicyStatus, string> = {
	idle: "Complete the required fields to check this spec against policy.",
	checking: "Checking against policy",
	ok: "Policy check passed",
	blocked: "Policy blocks this spec",
	unavailable: "The policy check could not run",
};

function StatusLine({ status, blocking }: { status: PolicyStatus; blocking: number }) {
	const tone =
		status === "ok"
			? "success"
			: status === "blocked"
				? "danger"
				: status === "unavailable"
					? "warn"
					: "muted";
	return (
		<p className="flex items-center gap-2 text-[13px]" role="status">
			<StatusDot tone={tone} live={status === "checking"} />
			{status === "checking" ? (
				<ProgressText
					text={STATUS_COPY.checking}
					color="#a1a1aa"
					shineColor="#f4f4f5"
					speed={2.2}
				/>
			) : (
				<span
					className={cn(status === "ok" && "text-success", status === "blocked" && "text-danger")}
				>
					{STATUS_COPY[status]}
					{blocking > 0 && status !== "blocked" ? ` (${blocking} to fix first)` : null}
				</span>
			)}
		</p>
	);
}

/** `ports.1.container` becomes "Ports, row 2". */
function describePath(path: string): string {
	const section = sectionForPath(path);
	const label = section ? sectionMeta(section).label : "Spec";
	const row = /\.(\d+)(\.|$)/.exec(path);
	return row ? `${label}, row ${Number(row[1]) + 1}` : label;
}

export interface PolicyPanelProps {
	status: PolicyStatus;
	issues: readonly FieldIssue[];
	/** Called with the section an issue belongs to, so the page can scroll or switch to it. */
	onJump?: (section: SectionId) => void;
	className?: string;
}

export function PolicyPanel({ status, issues, onJump, className }: PolicyPanelProps) {
	const ordered = [...errorsOnly(issues), ...issues.filter((i) => i.severity === "warn")];
	const blocking = errorsOnly(issues).length;
	return (
		<div className={cn("flex flex-col gap-3", className)}>
			<StatusLine status={status} blocking={blocking} />
			{ordered.length === 0 ? null : (
				<ul className="divide-y rounded-lg border">
					{ordered.map((i) => {
						const section = sectionForPath(i.path);
						const Icon = i.severity === "error" ? WarningOctagon : Warning;
						return (
							<li
								key={`${i.origin}:${i.path}:${i.message}`}
								className="flex items-start gap-2.5 px-3 py-2.5"
							>
								<Icon
									aria-hidden
									weight="fill"
									className={cn(
										"mt-0.5 size-4 shrink-0",
										i.severity === "error" ? "text-danger" : "text-warn",
									)}
								/>
								<div className="min-w-0 flex-1">
									<p className="text-[13px] leading-snug text-fg">{i.message}</p>
									<p className="mt-0.5 text-xs text-faint">
										{section && onJump ? (
											<button
												type="button"
												onClick={() => onJump(section)}
												className="rounded-xs text-muted underline-offset-4 hover:text-fg hover:underline focus-ring"
											>
												{describePath(i.path)}
											</button>
										) : (
											describePath(i.path)
										)}
										<span className="num ml-2">{i.path}</span>
									</p>
								</div>
							</li>
						);
					})}
				</ul>
			)}
			{status === "ok" && ordered.length === 0 ? (
				<p className="flex items-center gap-1.5 text-xs text-muted">
					<CheckCircle aria-hidden weight="fill" className="size-3.5 text-success" />
					No warnings.
				</p>
			) : null}
		</div>
	);
}

export function SpecPreview({ built, className }: { built: BuildResult; className?: string }) {
	if (!built.ok) {
		return (
			<p
				className={cn(
					"rounded-lg border border-dashed border-line-strong px-4 py-6 text-[13px] text-muted",
					className,
				)}
			>
				The preview appears once every required field is valid.
			</p>
		);
	}
	return (
		<CodeBlock
			className={className}
			code={toYaml(built.spec)}
			language="yaml"
			title="service.spec.yaml"
			maxHeight={520}
		/>
	);
}
