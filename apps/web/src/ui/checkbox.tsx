import { Check, Minus } from "@phosphor-icons/react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import { useFieldControl } from "./field";

export function Checkbox({
	className,
	id,
	...props
}: ComponentProps<typeof CheckboxPrimitive.Root>) {
	const field = useFieldControl(id);
	return (
		<CheckboxPrimitive.Root
			{...field}
			className={cn(
				"peer grid size-4 shrink-0 place-items-center rounded-xs border border-line-strong bg-surface-1 text-accent-fg",
				"transition-[background-color,border-color,transform] duration-150 active:scale-90 focus-ring",
				"disabled:cursor-not-allowed disabled:opacity-45",
				"data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=indeterminate]:border-accent data-[state=indeterminate]:bg-accent",
				className,
			)}
			{...props}
		>
			<CheckboxPrimitive.Indicator>
				{props.checked === "indeterminate" ? (
					<Minus weight="bold" className="size-3" />
				) : (
					<Check weight="bold" className="size-3" />
				)}
			</CheckboxPrimitive.Indicator>
		</CheckboxPrimitive.Root>
	);
}
