import * as RadioPrimitive from "@radix-ui/react-radio-group";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export interface SegmentedOption<T extends string> {
	value: T;
	label: ReactNode;
	disabled?: boolean;
}

/**
 * One choice out of a few, as touching buttons. It is a radio group underneath, so the arrow keys move
 * between the options and a screen reader announces the choice and its position.
 */
export function Segmented<T extends string>({
	label,
	value,
	onValueChange,
	options,
	disabled,
	className,
}: {
	/** Names the group for assistive technology. */
	label: string;
	value: T;
	onValueChange: (value: T) => void;
	options: readonly SegmentedOption<T>[];
	disabled?: boolean;
	className?: string;
}) {
	return (
		<RadioPrimitive.Root
			aria-label={label}
			value={value}
			disabled={disabled}
			onValueChange={(next) => onValueChange(next as T)}
			className={cn(
				"inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-line-strong bg-surface-1 p-1",
				className,
			)}
		>
			{options.map((o) => (
				<RadioPrimitive.Item
					key={o.value}
					value={o.value}
					disabled={o.disabled}
					className={cn(
						"inline-flex h-8 items-center gap-2 rounded-md border border-transparent px-3 text-[13px] font-medium text-muted",
						"transition-[background-color,color,border-color] duration-150 hover:text-fg focus-ring",
						"disabled:pointer-events-none disabled:opacity-45",
						"data-[state=checked]:border-accent-line data-[state=checked]:bg-accent-soft data-[state=checked]:text-fg",
					)}
				>
					{o.label}
				</RadioPrimitive.Item>
			))}
		</RadioPrimitive.Root>
	);
}
