import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";

const dot = cva("relative inline-flex shrink-0 rounded-full", {
	variants: {
		tone: {
			muted: "bg-faint",
			accent: "bg-accent",
			success: "bg-success",
			warn: "bg-warn",
			danger: "bg-danger",
			info: "bg-info",
		},
		size: { sm: "size-1.5", md: "size-2", lg: "size-2.5" },
	},
	defaultVariants: { tone: "muted", size: "md" },
});

const ring = cva("absolute inset-0 rounded-full animate-pulse-ring motion-reduce:hidden", {
	variants: {
		tone: {
			muted: "bg-faint",
			accent: "bg-accent",
			success: "bg-success",
			warn: "bg-warn",
			danger: "bg-danger",
			info: "bg-info",
		},
	},
	defaultVariants: { tone: "muted" },
});

export type StatusTone = NonNullable<VariantProps<typeof dot>["tone"]>;

export interface StatusDotProps extends VariantProps<typeof dot> {
	/** Pulses outward: use for states that are happening right now. */
	live?: boolean;
	label?: string;
	className?: string;
}

export function StatusDot({ tone, size, live, label, className }: StatusDotProps) {
	return (
		<span
			{...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
			className={cn(dot({ tone, size }), className)}
		>
			{live ? <span className={ring({ tone })} /> : null}
		</span>
	);
}
