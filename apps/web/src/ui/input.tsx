import { cva, type VariantProps } from "class-variance-authority";
import type { InputHTMLAttributes, ReactNode, Ref, TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/cn";
import { useFieldControl } from "./field";

const shell = cva(
	[
		"group/input flex w-full items-center gap-2 border bg-surface-1 text-fg",
		"transition-[border-color,box-shadow,background-color] duration-150",
		"hover:border-white/20 focus-within:border-accent focus-within:ring-[3px] focus-within:ring-accent/20",
		"has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50",
	],
	{
		variants: {
			size: {
				sm: "h-7 rounded-md px-2 text-xs",
				md: "h-8 rounded-md px-2.5 text-[13px]",
				lg: "h-10 rounded-lg px-3 text-sm",
			},
			invalid: {
				true: "border-danger/60 hover:border-danger focus-within:border-danger focus-within:ring-danger/20",
				false: "border-line-strong",
			},
		},
		defaultVariants: { size: "md", invalid: false },
	},
);

export interface InputProps
	extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "prefix">,
		Pick<NonNullable<VariantProps<typeof shell>>, "size"> {
	leading?: ReactNode;
	trailing?: ReactNode;
	invalid?: boolean;
	mono?: boolean;
	wrapperClassName?: string;
	ref?: Ref<HTMLInputElement>;
}

export function Input({
	size,
	leading,
	trailing,
	invalid,
	mono,
	className,
	wrapperClassName,
	id,
	ref,
	...props
}: InputProps) {
	const field = useFieldControl(id);
	const isInvalid = invalid ?? field["aria-invalid"] === true;
	return (
		<div className={cn(shell({ size, invalid: isInvalid }), wrapperClassName)}>
			{leading ? <span className="flex shrink-0 items-center text-faint">{leading}</span> : null}
			<input
				ref={ref}
				{...field}
				aria-invalid={isInvalid || undefined}
				className={cn(
					"h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint disabled:cursor-not-allowed",
					mono && "num",
					className,
				)}
				{...props}
			/>
			{trailing ? <span className="flex shrink-0 items-center text-muted">{trailing}</span> : null}
		</div>
	);
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
	invalid?: boolean;
	mono?: boolean;
	ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({ className, invalid, mono, id, ref, rows = 4, ...props }: TextareaProps) {
	const field = useFieldControl(id);
	const isInvalid = invalid ?? field["aria-invalid"] === true;
	return (
		<textarea
			ref={ref}
			rows={rows}
			{...field}
			aria-invalid={isInvalid || undefined}
			className={cn(
				"w-full resize-y rounded-md border bg-surface-1 px-2.5 py-2 text-[13px] leading-relaxed text-fg outline-none",
				"placeholder:text-faint transition-[border-color,box-shadow] duration-150",
				"hover:border-white/20 focus-visible:border-accent focus-visible:ring-[3px] focus-visible:ring-accent/20",
				"disabled:cursor-not-allowed disabled:opacity-50",
				isInvalid
					? "border-danger/60 focus-visible:border-danger focus-visible:ring-danger/20"
					: "border-line-strong",
				mono && "num",
				className,
			)}
			{...props}
		/>
	);
}
