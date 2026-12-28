import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Panels are the exception, not the default: reach for `divide-y` / `border-t`
 * grouping first and use a panel when a block must read as a distinct surface.
 */
const panel = cva("rounded-lg border bg-surface-1", {
	variants: {
		variant: {
			flat: "border-line",
			raised: "border-line-strong bg-surface-2 shadow-pop",
			dashed: "border-dashed border-line-strong bg-transparent",
		},
	},
	defaultVariants: { variant: "flat" },
});

export interface PanelProps extends HTMLAttributes<HTMLDivElement>, VariantProps<typeof panel> {}

export function Panel({ className, variant, ...props }: PanelProps) {
	return <div className={cn(panel({ variant }), className)} {...props} />;
}

export interface PanelHeaderProps {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	className?: string;
}

export function PanelHeader({ title, description, actions, className }: PanelHeaderProps) {
	return (
		<div className={cn("flex items-start justify-between gap-4 border-b px-4 py-3", className)}>
			<div className="min-w-0">
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				{description ? <p className="mt-0.5 text-xs text-muted">{description}</p> : null}
			</div>
			{actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
		</div>
	);
}

export function PanelBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div className={cn("p-4", className)} {...props} />;
}
