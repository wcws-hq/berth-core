import * as RadioPrimitive from "@radix-ui/react-radio-group";
import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "@/lib/cn";

export function RadioGroup({ className, ...props }: ComponentProps<typeof RadioPrimitive.Root>) {
	return <RadioPrimitive.Root className={cn("grid gap-2", className)} {...props} />;
}

export interface RadioItemProps
	extends Omit<ComponentProps<typeof RadioPrimitive.Item>, "children"> {
	label: ReactNode;
	description?: ReactNode;
}

/** A radio with its label and optional description, laid out as one hit target. */
export function RadioItem({ label, description, className, id, ...props }: RadioItemProps) {
	const auto = useId();
	const itemId = id ?? auto;
	return (
		<div className="flex items-start gap-2.5">
			<RadioPrimitive.Item
				id={itemId}
				className={cn(
					"mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-line-strong bg-surface-1",
					"transition-[border-color,transform] duration-150 active:scale-90 focus-ring disabled:opacity-45",
					"data-[state=checked]:border-accent",
					className,
				)}
				{...props}
			>
				<RadioPrimitive.Indicator className="size-2 rounded-full bg-accent" />
			</RadioPrimitive.Item>
			<label htmlFor={itemId} className="cursor-pointer text-[13px] leading-5 text-fg">
				{label}
				{description ? <span className="block text-xs text-muted">{description}</span> : null}
			</label>
		</div>
	);
}
