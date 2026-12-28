import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion } from "motion/react";
import { type ComponentProps, createContext, use, useId, useState } from "react";
import { cn } from "@/lib/cn";

interface TabsCtx {
	value: string | undefined;
	layoutId: string;
}
const TabsContext = createContext<TabsCtx | null>(null);

/** The selected value and a layout id shared by everything in one `Tabs`, for indicator animation. */
export function useTabsState(): TabsCtx | null {
	return use(TabsContext);
}

export function Tabs({
	value,
	defaultValue,
	onValueChange,
	...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
	const [inner, setInner] = useState(defaultValue);
	const layoutId = useId();
	const current = value ?? inner;
	return (
		<TabsContext value={{ value: current, layoutId }}>
			<TabsPrimitive.Root
				value={value}
				defaultValue={defaultValue}
				onValueChange={(next) => {
					setInner(next);
					onValueChange?.(next);
				}}
				{...props}
			/>
		</TabsContext>
	);
}

export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
	return (
		<TabsPrimitive.List
			className={cn(
				"flex items-center gap-1 overflow-x-auto border-b [scrollbar-width:none]",
				className,
			)}
			{...props}
		/>
	);
}

export function TabsTrigger({
	className,
	children,
	value,
	...props
}: ComponentProps<typeof TabsPrimitive.Trigger>) {
	const ctx = use(TabsContext);
	const active = ctx?.value === value;
	return (
		<TabsPrimitive.Trigger
			value={value}
			className={cn(
				"relative -mb-px inline-flex h-9 shrink-0 items-center gap-2 rounded-t-md px-3 text-[13px] font-medium text-muted",
				"transition-colors hover:text-fg focus-ring data-[state=active]:text-fg disabled:opacity-45",
				className,
			)}
			{...props}
		>
			{children}
			{active && ctx ? (
				<motion.span
					layoutId={ctx.layoutId}
					className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent"
					transition={{ type: "spring", stiffness: 500, damping: 40 }}
				/>
			) : null}
		</TabsPrimitive.Trigger>
	);
}

export function TabsContent({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) {
	return (
		<TabsPrimitive.Content
			className={cn(
				"pt-4 outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
				className,
			)}
			{...props}
		/>
	);
}
