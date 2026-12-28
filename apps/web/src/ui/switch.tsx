import * as SwitchPrimitive from "@radix-ui/react-switch";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import { useFieldControl } from "./field";

export function Switch({ className, id, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
	const field = useFieldControl(id);
	return (
		<SwitchPrimitive.Root
			{...field}
			className={cn(
				"peer relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-line-strong bg-surface-2 p-0.5",
				"transition-colors duration-200 focus-ring disabled:cursor-not-allowed disabled:opacity-45",
				"data-[state=checked]:border-accent-line data-[state=checked]:bg-accent-soft",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb className="block size-3.5 translate-x-0 rounded-full bg-muted transition-[transform,background-color] duration-200 ease-spring data-[state=checked]:translate-x-4 data-[state=checked]:bg-accent" />
		</SwitchPrimitive.Root>
	);
}
