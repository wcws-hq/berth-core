import { X } from "@phosphor-icons/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { DialogOverlay } from "./dialog";
import { IconButton } from "./icon-button";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;

const sides = {
	right:
		"inset-y-0 right-0 border-l data-[state=open]:animate-sheet-in-right data-[state=closed]:animate-sheet-out-right",
	left: "inset-y-0 left-0 border-r data-[state=open]:animate-sheet-in-left data-[state=closed]:animate-sheet-out-left",
} as const;

export interface SheetContentProps
	extends Omit<ComponentProps<typeof DialogPrimitive.Content>, "title"> {
	title: ReactNode;
	description?: ReactNode;
	side?: keyof typeof sides;
	/** Visually hide the header (navigation drawers bring their own). */
	hideHeader?: boolean;
	width?: string;
}

export function SheetContent({
	title,
	description,
	side = "right",
	hideHeader,
	width = "w-[min(30rem,100vw)]",
	className,
	children,
	...props
}: SheetContentProps) {
	return (
		<DialogPrimitive.Portal>
			<DialogOverlay />
			<DialogPrimitive.Content
				className={cn(
					"fixed z-50 flex flex-col border-line-strong bg-surface-1 shadow-sheet outline-none",
					sides[side],
					width,
					className,
				)}
				{...props}
			>
				<div
					className={cn(
						"flex items-start justify-between gap-4 border-b px-5 py-4",
						hideHeader && "sr-only",
					)}
				>
					<div className="min-w-0">
						<DialogPrimitive.Title className="text-[15px] font-medium tracking-tight text-fg">
							{title}
						</DialogPrimitive.Title>
						{description ? (
							<DialogPrimitive.Description className="mt-1 text-[13px] text-muted">
								{description}
							</DialogPrimitive.Description>
						) : (
							<DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
						)}
					</div>
					{hideHeader ? null : (
						<DialogPrimitive.Close asChild>
							<IconButton label="Close" icon={<X />} size="sm" tooltip={false} />
						</DialogPrimitive.Close>
					)}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
			</DialogPrimitive.Content>
		</DialogPrimitive.Portal>
	);
}
