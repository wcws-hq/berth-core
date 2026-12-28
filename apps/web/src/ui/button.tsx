import { SpinnerGap } from "@phosphor-icons/react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "@/lib/cn";

const buttonStyles = cva(
	[
		"relative inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap font-medium",
		"transition-[transform,background-color,border-color,color,opacity] duration-150 ease-out",
		"active:translate-y-px active:scale-[0.98]",
		"focus-ring disabled:pointer-events-none disabled:not-aria-busy:opacity-45",
		"[&_svg]:shrink-0",
	],
	{
		variants: {
			variant: {
				primary: "bg-accent text-accent-fg hover:bg-accent-strong",
				secondary:
					"border border-line-strong bg-surface-2 text-fg hover:border-white/25 hover:bg-surface-3",
				outline: "border border-line-strong bg-transparent text-fg hover:bg-white/[0.04]",
				ghost: "bg-transparent text-muted hover:bg-white/[0.06] hover:text-fg",
				danger:
					"border border-danger/40 bg-danger-soft text-danger hover:border-danger/70 hover:bg-danger/20",
				link: "h-auto rounded-none p-0 text-accent underline-offset-4 hover:underline active:scale-100 active:translate-y-0",
				// takes the colour of the enclosing data-tone section: a section's own add and import actions
				tint: "border border-sec-line bg-sec-bg text-sec-fg hover:border-sec hover:bg-sec/20",
			},
			size: {
				sm: "h-7 rounded-md px-2.5 text-xs",
				md: "h-8 rounded-md px-3 text-[13px]",
				lg: "h-10 rounded-lg px-4 text-sm",
			},
		},
		defaultVariants: { variant: "secondary", size: "md" },
	},
);

type ButtonVariants = VariantProps<typeof buttonStyles>;

export interface ButtonProps
	extends ButtonHTMLAttributes<HTMLButtonElement>,
		NonNullable<ButtonVariants> {
	asChild?: boolean;
	loading?: boolean;
	/** Shown instead of the children while `loading`; keeps the width stable. */
	loadingLabel?: ReactNode;
	leadingIcon?: ReactNode;
	trailingIcon?: ReactNode;
	ref?: Ref<HTMLButtonElement>;
}

export function Button({
	className,
	variant,
	size,
	asChild = false,
	loading = false,
	loadingLabel,
	leadingIcon,
	trailingIcon,
	disabled,
	children,
	type,
	ref,
	...props
}: ButtonProps) {
	const classes = cn(buttonStyles({ variant, size }), className);
	if (asChild) {
		return (
			<Slot ref={ref} className={classes} {...props}>
				{children}
			</Slot>
		);
	}
	return (
		<button
			ref={ref}
			type={type ?? "button"}
			className={classes}
			disabled={disabled || loading}
			aria-busy={loading || undefined}
			{...props}
		>
			{loading ? (
				<>
					<SpinnerGap aria-hidden className="size-4 animate-spin" weight="bold" />
					{loadingLabel ?? children}
				</>
			) : (
				<>
					{leadingIcon}
					{children}
					{trailingIcon}
				</>
			)}
		</button>
	);
}
