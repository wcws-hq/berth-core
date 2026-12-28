import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

const badge = cva(
	"inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border font-medium leading-none",
	{
		variants: {
			tone: {
				neutral: "border-line-strong bg-white/[0.03] text-muted",
				accent: "border-accent-line bg-accent-soft text-accent",
				success: "border-success/30 bg-success-soft text-success",
				warn: "border-warn/30 bg-warn-soft text-warn",
				danger: "border-danger/30 bg-danger-soft text-danger",
				info: "border-info/30 bg-info-soft text-info",
			},
			size: {
				sm: "h-[18px] px-1.5 text-[10.5px]",
				md: "h-5 px-2 text-[11px]",
			},
			mono: { true: "num", false: "" },
		},
		defaultVariants: { tone: "neutral", size: "md", mono: false },
	},
);

type Tone = NonNullable<VariantProps<typeof badge>["tone"]>;

export interface BadgeProps
	extends HTMLAttributes<HTMLSpanElement>,
		Omit<VariantProps<typeof badge>, "tone"> {
	tone?: Tone;
}

export function Badge({ className, tone, size, mono, ...props }: BadgeProps) {
	return <span className={cn(badge({ tone, size, mono }), className)} {...props} />;
}
