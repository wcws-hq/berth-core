import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Kbd } from "./kbd";

export function TooltipProvider({ children }: { children: ReactNode }) {
	return (
		<TooltipPrimitive.Provider delayDuration={250} skipDelayDuration={150}>
			{children}
		</TooltipPrimitive.Provider>
	);
}

export interface TooltipProps {
	content: ReactNode;
	shortcut?: string;
	side?: "top" | "right" | "bottom" | "left";
	disabled?: boolean;
	children: ReactNode;
}

export function Tooltip({ content, shortcut, side = "top", disabled, children }: TooltipProps) {
	if (disabled) return children;
	return (
		<TooltipPrimitive.Root>
			<TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
			<TooltipPrimitive.Portal>
				<TooltipPrimitive.Content
					side={side}
					sideOffset={6}
					className={cn(
						"z-[70] flex max-w-xs items-center gap-2 rounded-md border border-line-strong bg-surface-2 px-2 py-1 text-xs text-fg shadow-pop",
						"data-[state=delayed-open]:animate-pop-in data-[state=instant-open]:animate-pop-in",
					)}
				>
					{content}
					{shortcut ? <Kbd>{shortcut}</Kbd> : null}
				</TooltipPrimitive.Content>
			</TooltipPrimitive.Portal>
		</TooltipPrimitive.Root>
	);
}
