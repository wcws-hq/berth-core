import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { BackupSubjectFields } from "./BackupSubjectFields";
import { destinationSummary } from "./backup-model";
import { CronPicker } from "./CronBuilder";
import {
	describeRetention,
	type ScheduleFormErrors,
	type ScheduleFormValues,
	toScheduleInput,
	validateScheduleForm,
} from "./cron-model";
import { useDestinations } from "./use-backup-options";
import {
	type BackupKind,
	type ScheduleKey,
	type Subject,
	scheduleUpsertBody,
	validateSubject,
} from "./volume-backup-model";

export type ScheduleRow = ScheduleKey;

export interface ScheduleDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Fixes the service (used from a database or service page). Otherwise the dialog asks for one. */
	serviceId?: string;
	/** Fixes what is backed up. Without it the dialog asks. */
	kind?: BackupKind;
	/** Fixes the volume of a volume schedule. */
	volumeName?: string;
	/** Present when editing; the subject and destination of an existing schedule are fixed. */
	schedule?: ScheduleRow;
}

export function ScheduleDialog(props: ScheduleDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, serviceId, kind, volumeName, schedule }: ScheduleDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const destinations = useDestinations();
	const editing = schedule !== undefined;
	const [subject, setSubject] = useState<Subject>({
		kind: schedule?.kind ?? kind ?? "database",
		serviceId: schedule?.serviceId ?? serviceId ?? "",
		volumeName: schedule?.volumeName ?? volumeName ?? "",
	});
	const [values, setValues] = useState<ScheduleFormValues>({
		targetId: schedule?.targetId ?? "",
		cron: schedule?.cron ?? "30 2 * * *",
		retentionCount: String(schedule?.retentionCount ?? 7),
		retentionDays:
			schedule?.retentionDays === null || schedule === undefined
				? ""
				: String(schedule.retentionDays),
		enabled: schedule?.enabled ?? true,
	});
	const [errors, setErrors] = useState<ScheduleFormErrors & Record<string, string | undefined>>({});
	const set = <K extends keyof ScheduleFormValues>(key: K, value: ScheduleFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));

	const save = useMutation(
		trpc.backup.schedule.upsert.mutationOptions({
			onSuccess: (row) => {
				void queryClient.invalidateQueries(trpc.backup.schedule.pathFilter());
				toast.success(editing ? "Schedule updated" : "Schedule saved", {
					description: `${row.serviceName ?? "Service"} to ${row.targetName ?? "destination"}`,
				});
				onOpenChange(false);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e))),
		}),
	);

	// A single-destination setup needs no choosing.
	const only = destinations.items.length === 1 ? destinations.items[0] : undefined;
	const targetId = values.targetId !== "" ? values.targetId : (only?.id ?? "");

	function submit(e: FormEvent) {
		e.preventDefault();
		const next = { ...values, targetId };
		const found: Record<string, string | undefined> = {
			...validateScheduleForm(next),
			...validateSubject(subject),
		};
		for (const key of Object.keys(found)) if (found[key] === undefined) delete found[key];
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		save.mutate(
			scheduleUpsertBody({
				serviceId: subject.serviceId,
				targetId,
				kind: subject.kind,
				volumeName: subject.kind === "volume" ? subject.volumeName : null,
				...toScheduleInput(next),
			}),
		);
	}

	const busy = save.isPending;
	const retentionCount = Number(values.retentionCount);
	const retentionDays = values.retentionDays.trim() === "" ? null : Number(values.retentionDays);
	const retentionOk =
		Number.isInteger(retentionCount) &&
		retentionCount >= 1 &&
		(retentionDays === null || Number.isInteger(retentionDays));

	return (
		<DialogContent
			size="lg"
			title={editing ? "Edit schedule" : "Schedule backups"}
			description="One schedule per database or volume and destination. Saving an existing pair changes it in place."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-5"
				aria-label="Backup schedule"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<div className="grid gap-4 sm:grid-cols-2">
					<BackupSubjectFields
						value={subject}
						onChange={setSubject}
						fixed={{
							...(schedule || kind ? { kind: schedule?.kind ?? kind ?? "database" } : {}),
							...(schedule || serviceId ? { serviceId: subject.serviceId } : {}),
							...(schedule?.volumeName || volumeName ? { volumeName: subject.volumeName } : {}),
						}}
						disabled={busy || editing}
						errors={{ serviceId: errors.serviceId, volumeName: errors.volumeName }}
					/>
					<Field
						label="Destination"
						required
						error={errors.targetId ?? null}
						helper={
							!destinations.isPending && destinations.items.length === 0 ? (
								<>
									None yet.{" "}
									<Link
										to="/backups?tab=destinations"
										className="text-accent underline-offset-4 hover:underline"
									>
										Add a destination
									</Link>{" "}
									first.
								</>
							) : undefined
						}
					>
						{destinations.isPending ? (
							<Skeleton className="h-8 w-full" />
						) : (
							<Select
								placeholder="Where backups are stored"
								disabled={busy || editing || destinations.items.length === 0}
								value={targetId}
								options={destinations.items.map((d) => ({
									value: d.id,
									label: d.name,
									hint: destinationSummary(d),
								}))}
								onValueChange={(v) => set("targetId", v)}
							/>
						)}
					</Field>
				</div>

				<CronPicker
					value={values.cron}
					onChange={(cron) => set("cron", cron)}
					error={errors.cron ?? null}
					disabled={busy}
				/>

				<div className="grid gap-4 sm:grid-cols-2">
					<Field
						label="Keep the last"
						required
						error={errors.retentionCount ?? null}
						helper="Number of backups."
					>
						<Input
							mono
							inputMode="numeric"
							autoComplete="off"
							value={values.retentionCount}
							disabled={busy}
							onChange={(e) => set("retentionCount", e.target.value)}
						/>
					</Field>
					<Field
						label="Delete older than"
						error={errors.retentionDays ?? null}
						helper="Days, optional. The newest backup is always kept."
					>
						<Input
							mono
							inputMode="numeric"
							autoComplete="off"
							placeholder="30"
							value={values.retentionDays}
							disabled={busy}
							onChange={(e) => set("retentionDays", e.target.value)}
						/>
					</Field>
				</div>
				{retentionOk ? (
					<p className="-mt-2 text-xs text-muted">
						{describeRetention(retentionCount, retentionDays)}
					</p>
				) : null}

				<div className="flex items-start justify-between gap-6 border-t pt-4">
					<div>
						<label htmlFor="schedule-enabled" className="text-[13px] font-medium text-fg">
							Enabled
						</label>
						<p className="mt-0.5 text-xs text-muted">
							A paused schedule keeps its settings but does not run.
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
						Save schedule
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
