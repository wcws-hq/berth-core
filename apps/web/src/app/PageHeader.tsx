import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { WordReveal } from "@/ui/text-motion";

export interface PageHeaderProps {
	title: string;
	description?: ReactNode;
	eyebrow?: string;
	actions?: ReactNode;
	className?: string;
}

/**
 * Every page starts with this: title (word-by-word blur-in), one-line description, and the
 * primary actions on the right. Stacks under `sm`.
 */
export function PageHeader({ title, description, eyebrow, actions, className }: PageHeaderProps) {
	return (
		<header
			className={cn(
				"flex flex-col gap-4 border-b pb-6 sm:flex-row sm:items-end sm:justify-between",
				className,
			)}
		>
			<div className="min-w-0">
				{eyebrow ? <p className="eyebrow mb-2">{eyebrow}</p> : null}
				<h1 className="text-[1.625rem] leading-tight font-semibold tracking-tight text-fg">
					<WordReveal key={title} text={title} />
				</h1>
				{description ? (
					<p className="mt-1.5 max-w-[60ch] text-[13px] text-muted">{description}</p>
				) : null}
			</div>
			{actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
		</header>
	);
}
