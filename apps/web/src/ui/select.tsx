import { CaretDown, Check } from "@phosphor-icons/react";
import * as SelectPrimitive from "@radix-ui/react-select";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { useFieldControl } from "./field";

interface SelectOption {
	value: string;
	label: string;
	hint?: ReactNode;
	disabled?: boolean;
}

export interface SelectProps {
	options: readonly SelectOption[];
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	placeholder?: string;
	disabled?: boolean;
	invalid?: boolean;
	id?: string;
	name?: string;
	className?: string;
	size?: "sm" | "md" | "lg";
}

const sizes = { sm: "h-7 text-xs", md: "h-8 text-[13px]", lg: "h-10 text-sm" } as const;

export function Select({
	options,
	placeholder = "Select",
	invalid,
	id,
	className,
	size = "md",
	...root
}: SelectProps) {
	const field = useFieldControl(id);
	const isInvalid = invalid ?? field["aria-invalid"] === true;
	return (
		<SelectPrimitive.Root {...root}>
			<SelectPrimitive.Trigger
				{...field}
				aria-invalid={isInvalid || undefined}
				className={cn(
					"group flex w-full items-center justify-between gap-2 rounded-md border bg-surface-1 px-2.5 text-left text-fg outline-none",
					"transition-[border-color,box-shadow] duration-150 hover:border-white/20",
					"focus-visible:border-accent focus-visible:ring-[3px] focus-visible:ring-accent/20",
					"data-[placeholder]:text-faint disabled:cursor-not-allowed disabled:opacity-50",
					isInvalid ? "border-danger/60" : "border-line-strong",
					sizes[size],
					className,
				)}
			>
				<SelectPrimitive.Value placeholder={placeholder} />
				<SelectPrimitive.Icon>
					<CaretDown
						aria-hidden
						className="size-3.5 text-faint transition-transform group-data-[state=open]:rotate-180"
					/>
				</SelectPrimitive.Icon>
			</SelectPrimitive.Trigger>
			<SelectPrimitive.Portal>
				<SelectPrimitive.Content
					position="popper"
					sideOffset={6}
					className="z-[60] max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border border-line-strong bg-surface-2 p-1 shadow-pop data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out"
				>
					<SelectPrimitive.Viewport>
						{options.map((o) => (
							<SelectPrimitive.Item
								key={o.value}
								value={o.value}
								disabled={o.disabled}
								className="relative flex cursor-default select-none items-center justify-between gap-3 rounded-md py-1.5 pr-8 pl-2 text-[13px] text-fg outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-white/[0.07]"
							>
								<SelectPrimitive.ItemText>{o.label}</SelectPrimitive.ItemText>
								{o.hint ? <span className="num text-[11px] text-faint">{o.hint}</span> : null}
								<SelectPrimitive.ItemIndicator className="absolute right-2 text-accent">
									<Check weight="bold" className="size-3.5" />
								</SelectPrimitive.ItemIndicator>
							</SelectPrimitive.Item>
						))}
					</SelectPrimitive.Viewport>
				</SelectPrimitive.Content>
			</SelectPrimitive.Portal>
		</SelectPrimitive.Root>
	);
}
