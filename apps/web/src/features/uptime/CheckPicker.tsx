import { Checkbox } from "@/ui/checkbox";
import { Field } from "@/ui/field";
import { ToneBadge } from "./UptimeBar";
import { type CheckDto, checkStateView } from "./uptime-model";

/** A list of checks with a checkbox each: which checks an incident or a maintenance window covers. */
export function CheckPicker({
	label,
	checks,
	value,
	onChange,
	error,
	disabled,
}: {
	label: string;
	checks: readonly CheckDto[];
	value: readonly string[];
	onChange: (ids: string[]) => void;
	error?: string | null;
	disabled?: boolean;
}) {
	const toggle = (id: string, on: boolean) =>
		onChange(on ? [...value, id] : value.filter((v) => v !== id));
	return (
		<Field label={label} required error={error ?? null}>
			{checks.length === 0 ? (
				<p className="rounded-lg border border-dashed px-3 py-4 text-[13px] text-muted">
					Create a check first, then pick it here.
				</p>
			) : (
				<ul className="max-h-48 divide-y overflow-y-auto rounded-lg border bg-surface-1">
					{checks.map((c) => {
						const state = checkStateView(c);
						const id = `pick-${c.id}`;
						return (
							<li key={c.id} className="flex items-center gap-3 px-3 py-2">
								<Checkbox
									id={id}
									checked={value.includes(c.id)}
									disabled={disabled}
									onCheckedChange={(on) => toggle(c.id, on === true)}
								/>
								<label
									htmlFor={id}
									className="min-w-0 flex-1 cursor-pointer truncate text-[13px] text-fg"
								>
									{c.name}
								</label>
								<ToneBadge tone={state.tone}>{state.label}</ToneBadge>
							</li>
						);
					})}
				</ul>
			)}
		</Field>
	);
}
