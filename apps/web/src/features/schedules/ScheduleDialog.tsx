import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { CronPicker } from "@/features/backups/CronBuilder";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	type CommandMode,
	emptyScheduleForm,
	formFromSchedule,
	mapScheduleErrors,
	SCHEDULE_CRON_POLICY,
	type ScheduleDto,
	type ScheduleFormValues,
	schedulePatch,
	toCreateInput,
	validateScheduleForm,
} from "./schedule-model";

export interface ScheduleDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	serviceId: string;
	/** Present when editing. */
	schedule?: ScheduleDto;
}

export function ScheduleDialog(props: ScheduleDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, serviceId, schedule }: ScheduleDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = schedule !== undefined;
	const [values, setValues] = useState<ScheduleFormValues>(() =>
		schedule ? formFromSchedule(schedule) : emptyScheduleForm(),
	);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const set = <K extends keyof ScheduleFormValues>(key: K, value: ScheduleFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));

	const done = (title: string, name: string) => {
		void queryClient.invalidateQueries(trpc.schedule.pathFilter());
		toast.success(title, { description: name });
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(mapScheduleErrors(apiFieldErrors(apiError(e))));
	const create = useMutation(
		trpc.schedule.create.mutationOptions({
			onSuccess: (row) => done("Schedule created", row.name),
			onError,
		}),
	);
	const update = useMutation(
		trpc.schedule.update.mutationOptions({
			onSuccess: (row) => done("Schedule updated", row.name),
			onError,
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateScheduleForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (schedule) {
			const patch = schedulePatch(schedule, values);
			if (Object.keys(patch).length === 0) {
				onOpenChange(false);
				return;
			}
			update.mutate({ id: schedule.id, ...patch });
		} else {
			create.mutate(toCreateInput(serviceId, values));
		}
	}

	const shell = values.mode === "shell";

	return (
		<DialogContent
			size="lg"
			title={editing ? `Edit ${schedule.name}` : "New schedule"}
			description="Runs a command inside this service's container on a timer. Times are UTC."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5" aria-label="Schedule">
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}

				<Field label="Name" required error={errors.name ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="Nightly cleanup"
						value={values.name}
						disabled={busy}
						onChange={(e) => set("name", e.target.value)}
					/>
				</Field>

				<CronPicker
					value={values.cron}
					onChange={(cron) => set("cron", cron)}
					error={errors.cron ?? null}
					disabled={busy}
					policy={SCHEDULE_CRON_POLICY}
				/>

				<div className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
						<span id="schedule-command-mode" className="text-[13px] font-medium text-fg">
							Command
						</span>
						<RadioGroup
							aria-labelledby="schedule-command-mode"
							orientation="horizontal"
							className="flex items-center gap-5"
							value={values.mode}
							disabled={busy}
							onValueChange={(mode) => set("mode", mode as CommandMode)}
						>
							<RadioItem value="shell" label="Shell command" />
							<RadioItem value="argv" label="Argument list" />
						</RadioGroup>
					</div>
					{shell ? (
						<Field
							label="Shell command"
							hideLabel
							error={errors.command ?? null}
							helper="Run by /bin/sh inside the container, so pipes, && and $VARIABLES work. Keep secrets in the service's environment variables: commands are stored as written."
						>
							<Textarea
								mono
								rows={4}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="node scripts/cleanup.js --older-than 30d"
								value={values.shell}
								disabled={busy}
								onChange={(e) => set("shell", e.target.value)}
							/>
						</Field>
					) : (
						<Field
							label="Arguments, one per line"
							hideLabel
							error={errors.command ?? null}
							helper="One argument per line. The first line is the program. It is run directly with no shell, so quotes, pipes and $VARIABLES are passed through as plain text."
						>
							<Textarea
								mono
								rows={5}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder={"node\nscripts/cleanup.js\n--older-than\n30d"}
								value={values.argvText}
								disabled={busy}
								onChange={(e) => set("argvText", e.target.value)}
							/>
						</Field>
					)}
				</div>

				<Field
					label="Timeout"
					required
					error={errors.timeoutSec ?? null}
					helper="Seconds, 1 to 3600. A run that takes longer is stopped and marked failed."
					className="sm:max-w-[16rem]"
				>
					<Input
						mono
						inputMode="numeric"
						autoComplete="off"
						value={values.timeoutSec}
						disabled={busy}
						trailing={<span className="text-xs text-faint">seconds</span>}
						onChange={(e) => set("timeoutSec", e.target.value)}
					/>
				</Field>

				<div className="flex items-start justify-between gap-6 border-t pt-4">
					<div>
						<label htmlFor="schedule-enabled" className="text-[13px] font-medium text-fg">
							Enabled
						</label>
						<p className="mt-0.5 text-xs text-muted">
							A paused schedule keeps its settings but does not run on its own.
						</p>
					</div>
					<Switch
						id="schedule-enabled"
						checked={values.enabled}
						disabled={busy}
						onCheckedChange={(v) => set("enabled", v)}
					/>
				</div>

				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Create schedule"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
