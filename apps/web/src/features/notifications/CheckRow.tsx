import { type ReactNode, useId } from "react";
import { cn } from "@/lib/cn";
import { Checkbox } from "@/ui/checkbox";

export interface CheckRowProps {
	checked: boolean | "indeterminate";
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean | undefined;
	children: ReactNode;
	className?: string;
	labelClassName?: string;
}

/** A checkbox with its label as one hit target. */
export function CheckRow({
	checked,
	onCheckedChange,
	disabled,
	children,
	className,
	labelClassName,
}: CheckRowProps) {
	const id = useId();
	return (
		<div className={cn("flex items-start gap-2.5", className)}>
			<Checkbox
				id={id}
				className="mt-0.5"
				checked={checked}
				disabled={disabled}
				onCheckedChange={(next) => onCheckedChange(next === true)}
			/>
			<label htmlFor={id} className={cn("min-w-0 flex-1 cursor-pointer", labelClassName)}>
				{children}
			</label>
		</div>
	);
}
