import type { Icon } from "@phosphor-icons/react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { SectionTone } from "./section-map";

export interface EmptyStateProps {
	icon: Icon;
	title: string;
	description?: ReactNode;
	actions?: ReactNode;
	/** Extra content under the actions, for example a copyable command. */
	children?: ReactNode;
	/** `panel` draws a dashed container, `inline` sits directly on the canvas. */
	variant?: "panel" | "inline";
	/** Colours the icon tile with a section family; without it the tile is mint. */
	tone?: SectionTone;
	className?: string;
}

export function EmptyState({
	icon: IconComponent,
	title,
	description,
	actions,
	children,
	variant = "panel",
	tone,
	className,
}: EmptyStateProps) {
	return (
		<motion.div
			data-tone={tone}
			initial={{ opacity: 0, y: 8 }}
			animate={{ opacity: 1, y: 0 }}
			transition={{ duration: 0.42, ease: [0.16, 1, 0.3, 1] }}
			className={cn(
				"flex flex-col items-center justify-center px-6 py-14 text-center",
				variant === "panel" && "rounded-lg border border-dashed border-line-strong",
				className,
			)}
		>
			<div className="relative mb-5 grid size-14 place-items-center">
				<span
					aria-hidden
					className={cn(
						"absolute inset-0 rounded-xl border",
						tone ? "border-sec-line/50" : "border-line",
					)}
				/>
				<span
					aria-hidden
					className={cn(
						"absolute inset-2 rounded-lg border",
						tone ? "border-sec-line bg-sec-bg" : "border-line-strong bg-surface-1",
					)}
				/>
				<IconComponent
					aria-hidden
					weight={tone ? "duotone" : "regular"}
					className={cn("relative size-5", tone ? "text-sec" : "text-accent")}
				/>
			</div>
			<h2 className="text-[15px] font-medium tracking-tight text-fg">{title}</h2>
			{description ? (
				<p className="mt-1.5 max-w-[46ch] text-pretty text-[13px] leading-relaxed text-muted">
					{description}
				</p>
			) : null}
			{actions ? (
				<div className="mt-5 flex flex-wrap items-center justify-center gap-2">{actions}</div>
			) : null}
			{children ? <div className="mt-6 w-full max-w-md">{children}</div> : null}
		</motion.div>
	);
}
