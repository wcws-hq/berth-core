import { useMemo, useState } from "react";
import { Input } from "@/ui/input";
import { CheckRow } from "./CheckRow";
import type { ScopeOption } from "./use-notification-data";

export interface ScopePickerProps {
	label: string;
	/** Singular noun for the empty and unknown wording, for example "project". */
	noun: string;
	options: readonly ScopeOption[];
	selected: readonly string[];
	onChange: (ids: string[]) => void;
	disabled?: boolean;
	loading?: boolean;
	/** Shown instead of the list when the caller may not read this kind of resource. */
	unavailable?: string | undefined;
}

/**
 * Multi-select checklist with a filter. Ids that are selected but no longer listed (deleted, or not
 * readable by the caller) stay visible so they can still be removed.
 */
export function ScopePicker({
	label,
	noun,
	options,
	selected,
	onChange,
	disabled,
	loading,
	unavailable,
}: ScopePickerProps) {
	const [query, setQuery] = useState("");
	const rows = useMemo(() => {
		const known = new Set(options.map((o) => o.id));
		const orphans = selected
			.filter((s) => !known.has(s))
			.map((s): ScopeOption => ({ id: s, label: `Unknown ${noun}`, hint: s }));
		return [...options, ...orphans];
	}, [options, selected, noun]);
	const needle = query.trim().toLowerCase();
	const visible = needle
		? rows.filter((r) => `${r.label} ${r.hint ?? ""}`.toLowerCase().includes(needle))
		: rows;

	const toggle = (rowId: string, on: boolean) =>
		onChange(on ? [...selected, rowId] : selected.filter((s) => s !== rowId));

	return (
		<div className="flex min-w-0 flex-col gap-2">
			<div className="flex items-baseline justify-between gap-3">
				<span className="text-[13px] font-medium text-fg">{label}</span>
				<span className="num text-xs text-faint">{selected.length} selected</span>
			</div>
			{unavailable ? (
				<p className="rounded-md border border-dashed border-line-strong px-3 py-4 text-xs text-muted">
					{unavailable}
				</p>
			) : (
				<>
					<Input
						size="sm"
						type="search"
						aria-label={`Filter ${label.toLowerCase()}`}
						placeholder={`Filter ${label.toLowerCase()}`}
						value={query}
						disabled={disabled}
						onChange={(e) => setQuery(e.target.value)}
					/>
					<fieldset className="m-0 max-h-44 min-w-0 divide-y divide-line-faint overflow-y-auto rounded-md border border-line-strong p-0">
						<legend className="sr-only">{label}</legend>
						{loading ? (
							<p className="px-3 py-4 text-xs text-muted">Loading...</p>
						) : visible.length === 0 ? (
							<p className="px-3 py-4 text-xs text-muted">
								{rows.length === 0 ? `No ${noun}s yet.` : `No ${noun} matches that filter.`}
							</p>
						) : (
							visible.map((row) => (
								<CheckRow
									key={row.id}
									className="items-center px-3 py-1.5 hover:bg-white/[0.03]"
									labelClassName="flex items-center gap-2 text-[13px]"
									checked={selected.includes(row.id)}
									disabled={disabled}
									onCheckedChange={(on) => toggle(row.id, on)}
								>
									<span className="min-w-0 flex-1 truncate text-fg">{row.label}</span>
									{row.hint ? (
										<span className="num max-w-[45%] shrink-0 truncate text-[11px] text-faint">
											{row.hint}
										</span>
									) : null}
								</CheckRow>
							))
						)}
					</fieldset>
				</>
			)}
		</div>
	);
}
