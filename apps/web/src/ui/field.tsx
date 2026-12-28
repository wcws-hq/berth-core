import { WarningCircle } from "@phosphor-icons/react";
import { createContext, type ReactNode, use, useId } from "react";
import { cn } from "@/lib/cn";

interface FieldControl {
	id: string;
	describedBy: string | undefined;
	invalid: boolean;
	required: boolean;
}

const FieldContext = createContext<FieldControl | null>(null);

/** Props a form control needs to join the surrounding Field (id, aria wiring). */
export function useFieldControl(overrideId?: string) {
	const ctx = use(FieldContext);
	return {
		id: overrideId ?? ctx?.id,
		"aria-describedby": ctx?.describedBy,
		"aria-invalid": ctx?.invalid ? true : undefined,
		"aria-required": ctx?.required ? true : undefined,
	} as const;
}

export interface FieldProps {
	label: ReactNode;
	helper?: ReactNode;
	error?: string | null;
	required?: boolean;
	/** Right-aligned content on the label row, for example a "Forgot?" link. */
	labelAside?: ReactNode;
	hideLabel?: boolean;
	className?: string;
	children: ReactNode;
}

/** Label above, control, helper text, then the error below (gap-2 rhythm). */
export function Field({
	label,
	helper,
	error,
	required,
	labelAside,
	hideLabel,
	className,
	children,
}: FieldProps) {
	const id = useId();
	const helperId = `${id}-help`;
	const errorId = `${id}-error`;
	const describedBy =
		[error ? errorId : null, helper ? helperId : null].filter(Boolean).join(" ") || undefined;

	return (
		<FieldContext value={{ id, describedBy, invalid: Boolean(error), required: Boolean(required) }}>
			<div className={cn("flex flex-col gap-2", className)}>
				<div className={cn("flex items-baseline justify-between gap-3", hideLabel && "sr-only")}>
					<label htmlFor={id} className="text-[13px] font-medium text-fg">
						{label}
						{required ? (
							<span aria-hidden className="ml-0.5 text-faint">
								*
							</span>
						) : null}
					</label>
					{labelAside}
				</div>
				{children}
				{helper && !error ? (
					<p id={helperId} className="text-xs text-muted">
						{helper}
					</p>
				) : null}
				{error ? (
					<p id={errorId} role="alert" className="flex items-start gap-1.5 text-xs text-danger">
						<WarningCircle aria-hidden className="mt-px size-3.5 shrink-0" weight="fill" />
						<span>{error}</span>
					</p>
				) : null}
			</div>
		</FieldContext>
	);
}
