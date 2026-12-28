import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "@/lib/cn";
import { Tooltip } from "./tooltip";

const iconButton = cva(
	[
		"inline-flex shrink-0 select-none items-center justify-center rounded-md",
		"transition-[transform,background-color,color,border-color] duration-150 ease-out",
		"active:scale-90 focus-ring disabled:pointer-events-none disabled:opacity-45",
	],
	{
		variants: {
			variant: {
				ghost: "text-muted hover:bg-white/[0.07] hover:text-fg",
				outline: "border border-line-strong text-muted hover:border-white/25 hover:text-fg",
				solid: "border border-line-strong bg-surface-2 text-fg hover:bg-surface-3",
			},
			size: {
				sm: "size-7 [&_svg]:size-4",
				md: "size-8 [&_svg]:size-[18px]",
				lg: "size-10 [&_svg]:size-5",
			},
		},
		defaultVariants: { variant: "ghost", size: "md" },
	},
);

export interface IconButtonProps
	extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label">,
		VariantProps<typeof iconButton> {
	/** Icon-only controls must be named. */
	label: string;
	icon: ReactNode;
	shortcut?: string;
	tooltip?: boolean;
	ref?: Ref<HTMLButtonElement>;
}

export function IconButton({
	label,
	icon,
	shortcut,
	tooltip = true,
	variant,
	size,
	className,
	type,
	ref,
	...props
}: IconButtonProps) {
	return (
		<Tooltip content={label} shortcut={shortcut} disabled={!tooltip}>
			<button
				ref={ref}
				type={type ?? "button"}
				aria-label={label}
				className={cn(iconButton({ variant, size }), className)}
				{...props}
			>
				{icon}
			</button>
		</Tooltip>
	);
}
