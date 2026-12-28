import * as PopoverPrimitive from "@radix-ui/react-popover";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;

export function PopoverContent({
	className,
	align = "start",
	sideOffset = 6,
	...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
	return (
		<PopoverPrimitive.Portal>
			<PopoverPrimitive.Content
				align={align}
				sideOffset={sideOffset}
				className={cn(
					"z-[60] w-72 rounded-lg border border-line-strong bg-surface-2 p-3 text-[13px] text-fg shadow-pop outline-none",
					"data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
					className,
				)}
				{...props}
			/>
		</PopoverPrimitive.Portal>
	);
}
