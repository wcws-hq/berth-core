import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { SectionTone } from "@/ui/section-map";

/** Inline banner for a failed or finished form submission. */
export function FormAlert({
	tone = "danger",
	children,
	className,
}: {
	tone?: "danger" | "success" | "warn";
	children: ReactNode;
	className?: string;
}) {
	const Icon = tone === "success" ? CheckCircle : WarningCircle;
	return (
		<div
			role={tone === "danger" ? "alert" : "status"}
			className={cn(
				"flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px]",
				tone === "danger" && "border-danger/30 bg-danger-soft text-danger",
				tone === "success" && "border-success/30 bg-success-soft text-success",
				tone === "warn" && "border-warn/30 bg-warn-soft text-warn",
				className,
			)}
		>
			<Icon aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
			<div className="min-w-0">{children}</div>
		</div>
	);
}

/** A titled block on a settings page: heading and one-line help on the left, content on the right (stacked on mobile). */
export function SettingsBlock({
	title,
	description,
	children,
	aside,
	tone,
}: {
	title: string;
	description?: ReactNode;
	children: ReactNode;
	aside?: ReactNode;
	/** Colour family of the block: tints its actions and puts a marker before the title. */
	tone?: SectionTone;
}) {
	return (
		<section
			data-tone={tone}
			className="grid gap-x-10 gap-y-4 border-b py-7 first:pt-0 last:border-b-0 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]"
		>
			<div>
				<div className="flex items-center justify-between gap-3">
					<h2 className="flex items-center gap-2 text-[14px] font-medium tracking-tight text-fg">
						{tone ? <span aria-hidden className="h-3.5 w-0.5 rounded-full bg-sec" /> : null}
						{title}
					</h2>
					{aside}
				</div>
				{description ? (
					<p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p>
				) : null}
			</div>
			<div className="min-w-0">{children}</div>
		</section>
	);
}

export function formatDateTime(iso: string): string {
	return new Intl.DateTimeFormat(undefined, {
		year: "numeric",
		month: "short",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).format(new Date(iso));
}

export function formatRelative(iso: string, now = Date.now()): string {
	const diff = new Date(iso).getTime() - now;
	const abs = Math.abs(diff);
	const units: [Intl.RelativeTimeFormatUnit, number][] = [
		["day", 86_400_000],
		["hour", 3_600_000],
		["minute", 60_000],
	];
	const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
	for (const [unit, ms] of units) {
		if (abs >= ms) return fmt.format(Math.round(diff / ms), unit);
	}
	return "just now";
}
