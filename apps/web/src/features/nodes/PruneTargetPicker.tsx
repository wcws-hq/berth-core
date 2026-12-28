import type { PruneTargets } from "@wcws/shared";
import { useId } from "react";
import { Checkbox } from "@/ui/checkbox";
import { PRUNE_TARGET_INFO, PRUNE_TARGET_ORDER } from "./cleanup-model";

/** The kinds of resource a cleanup may remove, each with what it means. Build cache needs a building node. */
export function PruneTargetPicker({
	value,
	onChange,
	canBuild,
	disabled = false,
	error,
}: {
	value: PruneTargets;
	onChange: (next: PruneTargets) => void;
	canBuild: boolean;
	disabled?: boolean;
	error?: string | null;
}) {
	const base = useId();
	return (
		<fieldset className="flex flex-col gap-3" disabled={disabled}>
			<legend className="sr-only">What to clean up</legend>
			{PRUNE_TARGET_ORDER.map((key) => {
				const info = PRUNE_TARGET_INFO[key];
				const unavailable = info.needsBuild === true && !canBuild;
				const id = `${base}-${key}`;
				return (
					<div key={key} className="flex items-start gap-3">
						<Checkbox
							id={id}
							checked={value[key]}
							disabled={disabled || unavailable}
							onCheckedChange={(v) => onChange({ ...value, [key]: v === true })}
							className="mt-0.5"
						/>
						<label htmlFor={id} className="min-w-0 cursor-pointer">
							<span
								className={
									info.destructive
										? "text-[13px] font-medium text-danger"
										: "text-[13px] font-medium text-fg"
								}
							>
								{info.label}
							</span>
							<span className="mt-0.5 block text-xs leading-relaxed text-muted">
								{unavailable ? "This server does not build images." : info.description}
							</span>
						</label>
					</div>
				);
			})}
			{error ? (
				<p role="alert" className="text-xs text-danger">
					{error}
				</p>
			) : null}
		</fieldset>
	);
}
