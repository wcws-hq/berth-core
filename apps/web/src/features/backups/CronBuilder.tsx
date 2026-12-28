import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import {
	builderToCron,
	type CronBuilder as CronBuilderState,
	type CronPolicy,
	cronError,
	describeCron,
	type Frequency,
	nextRuns,
	parseCron,
	WEEKDAYS,
} from "./cron-model";

const FREQUENCIES: { value: Frequency; label: string }[] = [
	{ value: "hourly", label: "Every hour" },
	{ value: "daily", label: "Every day" },
	{ value: "weekly", label: "Every week" },
	{ value: "monthly", label: "Every month" },
	{ value: "custom", label: "Custom cron" },
];

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);
const pad = (n: number) => String(n).padStart(2, "0");
const HOURS = range(0, 23).map((h) => ({ value: String(h), label: pad(h) }));
const MINUTES = range(0, 59).map((m) => ({ value: String(m), label: pad(m) }));
const DAYS = range(1, 28).map((d) => ({ value: String(d), label: String(d) }));
const WEEKDAY_OPTIONS = WEEKDAYS.map((label, i) => ({ value: String(i), label }));

const runFormat = new Intl.DateTimeFormat("en-GB", {
	weekday: "short",
	day: "numeric",
	month: "short",
	hour: "2-digit",
	minute: "2-digit",
	timeZone: "UTC",
});

export interface CronPickerProps {
	/** The expression. The builder is derived from it, so the two never disagree. */
	value: string;
	onChange: (expression: string) => void;
	error?: string | null;
	disabled?: boolean;
	/** Shortest allowed gap between runs. Defaults to the backup policy (5 minutes). */
	policy?: CronPolicy;
}

/**
 * Presets for the common cases and a raw field for the rest. Always shows what the expression
 * means in words and the next three firing times, in UTC like the server evaluates them.
 */
export function CronPicker({ value, onChange, error, disabled, policy }: CronPickerProps) {
	const [frequency, setFrequency] = useState<Frequency>(() => parseCron(value).frequency);
	// Fields of the last preset the expression matched; a custom expression falls back to defaults.
	const parsed = useMemo(() => parseCron(value), [value]);
	const builder: CronBuilderState = { ...parsed, frequency };
	const custom = frequency === "custom";

	const update = (patch: Partial<CronBuilderState>) => {
		onChange(builderToCron({ ...builder, ...patch, frequency: patch.frequency ?? frequency }));
	};
	function pickFrequency(next: Frequency) {
		setFrequency(next);
		if (next !== "custom") update({ frequency: next });
	}

	const problem = cronError(value, new Date(), policy);
	const sentence = problem ? null : describeCron(value);
	const upcoming = useMemo(() => (problem ? [] : nextRuns(value, 3)), [value, problem]);

	return (
		<div className="flex flex-col gap-3">
			<div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
				<Field label="Frequency">
					<Select
						options={FREQUENCIES}
						value={frequency}
						disabled={disabled}
						onValueChange={(next) => pickFrequency(next as Frequency)}
					/>
				</Field>
				{custom ? null : (
					<div className="flex items-end gap-2">
						{builder.frequency === "weekly" ? (
							<Field label="On" hideLabel={false}>
								<Select
									options={WEEKDAY_OPTIONS}
									value={String(builder.weekday)}
									disabled={disabled}
									onValueChange={(v) => update({ weekday: Number(v) })}
									className="w-32"
								/>
							</Field>
						) : null}
						{builder.frequency === "monthly" ? (
							<Field label="Day">
								<Select
									options={DAYS}
									value={String(builder.dayOfMonth)}
									disabled={disabled}
									onValueChange={(v) => update({ dayOfMonth: Number(v) })}
									className="w-20"
								/>
							</Field>
						) : null}
						{builder.frequency === "hourly" ? null : (
							<Field label="Hour (UTC)">
								<Select
									options={HOURS}
									value={String(builder.hour)}
									disabled={disabled}
									onValueChange={(v) => update({ hour: Number(v) })}
									className="w-20"
								/>
							</Field>
						)}
						<Field label="Minute">
							<Select
								options={MINUTES}
								value={String(builder.minute)}
								disabled={disabled}
								onValueChange={(v) => update({ minute: Number(v) })}
								className="w-20"
							/>
						</Field>
					</div>
				)}
			</div>
			{custom ? (
				<Field
					label="Cron expression"
					error={null}
					helper="Five fields: minute hour day-of-month month day-of-week. Evaluated in UTC."
				>
					<Input
						mono
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						placeholder="0 3 * * 1-5"
						value={value}
						invalid={problem !== null}
						disabled={disabled}
						onChange={(e) => onChange(e.target.value)}
					/>
				</Field>
			) : null}

			<div
				aria-live="polite"
				className={cn(
					"rounded-lg border px-3 py-2.5",
					problem ? "border-danger/30 bg-danger-soft" : "border-line-strong bg-surface-1",
				)}
			>
				{problem ? (
					<p className="text-[13px] text-danger">{custom ? problem : (error ?? problem)}</p>
				) : (
					<>
						<p className="text-[13px] font-medium text-fg">
							{sentence ?? "Custom schedule"}
							<span className="num ml-2 text-xs font-normal text-faint">{value.trim()}</span>
						</p>
						<ul className="mt-1.5 flex flex-col gap-0.5">
							{upcoming.map((d) => (
								<li key={d.toISOString()} className="num text-xs text-muted">
									{runFormat.format(d)} UTC
								</li>
							))}
						</ul>
					</>
				)}
			</div>
		</div>
	);
}
