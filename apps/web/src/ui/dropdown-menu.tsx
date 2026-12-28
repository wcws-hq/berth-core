import { Check } from "@phosphor-icons/react";
import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";

export const DropdownMenu = MenuPrimitive.Root;
export const DropdownMenuTrigger = MenuPrimitive.Trigger;

const panel =
	"z-[60] min-w-48 overflow-hidden rounded-lg border border-line-strong bg-surface-2 p-1 shadow-pop data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out";
const item =
	"relative flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-fg outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-white/[0.07] [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted";

export function DropdownMenuContent({
	className,
	sideOffset = 6,
	...props
}: ComponentProps<typeof MenuPrimitive.Content>) {
	return (
		<MenuPrimitive.Portal>
			<MenuPrimitive.Content sideOffset={sideOffset} className={cn(panel, className)} {...props} />
		</MenuPrimitive.Portal>
	);
}

export interface DropdownMenuItemProps extends ComponentProps<typeof MenuPrimitive.Item> {
	icon?: ReactNode;
	shortcut?: string;
	tone?: "default" | "danger";
}

export function DropdownMenuItem({
	className,
	icon,
	shortcut,
	tone = "default",
	children,
	...props
}: DropdownMenuItemProps) {
	return (
		<MenuPrimitive.Item
			className={cn(
				item,
				tone === "danger" && "text-danger data-[highlighted]:bg-danger-soft [&_svg]:text-danger",
				className,
			)}
			{...props}
		>
			{icon}
			<span className="flex-1 truncate">{children}</span>
			{shortcut ? <span className="num text-[11px] text-faint">{shortcut}</span> : null}
		</MenuPrimitive.Item>
	);
}

export function DropdownMenuCheckboxItem({
	className,
	children,
	...props
}: ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
	return (
		<MenuPrimitive.CheckboxItem className={cn(item, "pl-7", className)} {...props}>
			<span className="absolute left-2 flex size-4 items-center justify-center">
				<MenuPrimitive.ItemIndicator>
					<Check weight="bold" className="text-accent!" />
				</MenuPrimitive.ItemIndicator>
			</span>
			{children}
		</MenuPrimitive.CheckboxItem>
	);
}

export function DropdownMenuLabel({
	className,
	...props
}: ComponentProps<typeof MenuPrimitive.Label>) {
	return <MenuPrimitive.Label className={cn("eyebrow px-2 py-1.5", className)} {...props} />;
}

export function DropdownMenuSeparator({
	className,
	...props
}: ComponentProps<typeof MenuPrimitive.Separator>) {
	return (
		<MenuPrimitive.Separator className={cn("-mx-1 my-1 h-px bg-line", className)} {...props} />
	);
}
