import { CalendarCheck, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { CronPicker } from "@/features/backups/CronBuilder";
import { describeCron, formatUtc } from "@/features/backups/cron-model";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { FormAlert } from "@/features/org/shared-ui";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	CLEANUP_CRON_POLICY,
	type CleanupFormErrors,
	type CleanupFormValues,
	scheduleToForm,
	selectedTargetLabels,
	toScheduleBody,
	validateCleanupForm,
} from "./cleanup-model";
import { PruneTargetPicker } from "./PruneTargetPicker";

type StoredSchedule = {
	cron: string;
	targets: CleanupFormValues["targets"];
	enabled: boolean;
};

function ScheduleDialog({
	nodeId,
	schedule,
	canBuild,
	onClose,
}: {
	nodeId: string;
	schedule: StoredSchedule | null;
	canBuild: boolean;
	onClose: () => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [values, setValues] = useState<CleanupFormValues>(() => scheduleToForm(schedule));
	const [errors, setErrors] = useState<CleanupFormErrors & { server?: string }>({});
	const save = useMutation(trpc.node.setCleanupSchedule.mutationOptions());
	const set = <K extends keyof CleanupFormValues>(key: K, value: CleanupFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));

	async function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateCleanupForm(values, { canBuild });
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		try {
			await save.mutateAsync(toScheduleBody(nodeId, values));
			void queryClient.invalidateQueries(trpc.node.cleanupSchedule.pathFilter());
			toast.success("Automatic cleanup saved");
			onClose();
		} catch (err) {
			setErrors({ server: apiError(err).message });
		}
	}

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent
				size="lg"
				title={schedule ? "Edit automatic cleanup" : "Set up automatic cleanup"}
				description="Runs on the server at the times below, in UTC. The same safety rules apply as for a manual cleanup."
			>
				<form
					onSubmit={(e) => void submit(e)}
					noValidate
					className="flex flex-col gap-5"
					aria-label="Cleanup schedule"
				>
					{errors.server ? <FormAlert>{errors.server}</FormAlert> : null}
					<PruneTargetPicker
						value={values.targets}
						onChange={(targets) => set("targets", targets)}
						canBuild={canBuild}
						disabled={save.isPending}
						error={errors.targets ?? null}
					/>
					<CronPicker
						value={values.cron}
						onChange={(cron) => set("cron", cron)}
						error={errors.cron ?? null}
						disabled={save.isPending}
						policy={CLEANUP_CRON_POLICY}
					/>
					{values.targets.unusedVolumes ? (
						<div className="flex flex-col gap-2">
							<div className="flex items-start gap-2.5">
								<Checkbox
									id="cleanup-confirm-volumes"
									checked={values.confirmVolumes}
									onCheckedChange={(v) => set("confirmVolumes", v === true)}
									className="mt-0.5"
								/>
								<label
									htmlFor="cleanup-confirm-volumes"
									className="text-xs leading-relaxed text-muted"
								>
									I understand that every run deletes the data of volumes no container uses at that
									moment.
								</label>
							</div>
							{errors.confirmVolumes ? (
								<p role="alert" className="text-xs text-danger">
									{errors.confirmVolumes}
								</p>
							) : null}
						</div>
					) : null}
					<div className="flex items-start justify-between gap-6 border-t pt-4">
						<div>
							<label htmlFor="cleanup-enabled" className="text-[13px] font-medium text-fg">
								Enabled
							</label>
							<p className="mt-0.5 text-xs text-muted">
								A paused schedule keeps its settings but does not run.
							</p>
						</div>
						<Switch
							id="cleanup-enabled"
							checked={values.enabled}
							disabled={save.isPending}
							onCheckedChange={(v) => set("enabled", v)}
						/>
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="ghost" disabled={save.isPending}>
								Cancel
							</Button>
						</DialogClose>
						<Button type="submit" variant="primary" loading={save.isPending} loadingLabel="Saving">
							Save schedule
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** The automatic cleanup of one server: its times, targets and state, with the cron picker in the editor. */
export function CleanupSchedule({
	nodeId,
	canBuild,
	canEdit,
}: {
	nodeId: string;
	canBuild: boolean;
	canEdit: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const query = useQuery(trpc.node.cleanupSchedule.queryOptions({ id: nodeId }));
	const remove = useMutation(trpc.node.deleteCleanupSchedule.mutationOptions());
	const [editing, setEditing] = useState(false);
	const [removing, setRemoving] = useState(false);

	let body: React.ReactNode;
	if (query.isPending) body = <Skeleton className="h-16 w-full" />;
	else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load the cleanup schedule"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	} else if (query.data === null) {
		body = (
			<EmptyState
				variant="inline"
				icon={CalendarCheck}
				title="No automatic cleanup"
				description="Schedule a weekly cleanup so build leftovers do not fill the disk."
				actions={
					canEdit ? (
						<Button
							variant="primary"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setEditing(true)}
						>
							Set up
						</Button>
					) : null
				}
			/>
		);
	} else {
		const s = query.data;
		body = (
			<div className="flex flex-col gap-3">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div>
						<p className="flex items-center gap-2 text-[13px] text-fg">
							{describeCron(s.cron) ?? "Custom schedule"}
							<Badge size="sm" tone={s.enabled ? "success" : "neutral"}>
								{s.enabled ? "enabled" : "paused"}
							</Badge>
						</p>
						<p className="num mt-0.5 text-xs text-faint">{s.cron} (UTC)</p>
					</div>
					{canEdit ? (
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="outline"
								leadingIcon={<PencilSimple className="size-3.5" />}
								onClick={() => setEditing(true)}
							>
								Edit
							</Button>
							<Button
								size="sm"
								variant="ghost"
								leadingIcon={<Trash className="size-3.5" />}
								onClick={() => setRemoving(true)}
							>
								Remove
							</Button>
						</div>
					) : null}
				</div>
				<dl className="grid gap-x-8 gap-y-3 text-[13px] sm:grid-cols-3">
					<div>
						<dt className="eyebrow">Removes</dt>
						<dd className="mt-1 text-fg">{selectedTargetLabels(s.targets).join(", ")}</dd>
					</div>
					<div>
						<dt className="eyebrow">Next run</dt>
						<dd className="num mt-1 text-fg">
							{s.enabled && s.nextRunAt ? formatUtc(s.nextRunAt) : "paused"}
						</dd>
					</div>
					<div>
						<dt className="eyebrow">Last run</dt>
						<dd className="num mt-1 text-fg">
							{s.lastRunAt ? relativeTime(s.lastRunAt) : "never"}
						</dd>
					</div>
				</dl>
			</div>
		);
	}

	return (
		<section aria-label="Automatic cleanup" className="flex flex-col gap-4">
			<h3 className="text-[14px] font-medium tracking-tight text-fg">Automatic cleanup</h3>
			{body}
			{editing ? (
				<ScheduleDialog
					nodeId={nodeId}
					schedule={query.data ?? null}
					canBuild={canBuild}
					onClose={() => setEditing(false)}
				/>
			) : null}
			<ConfirmAction
				open={removing}
				onOpenChange={setRemoving}
				title="Remove the automatic cleanup?"
				description="Nothing is cleaned up automatically from now on. The history stays."
				confirmLabel="Remove schedule"
				onConfirm={async () => {
					await remove.mutateAsync({ id: nodeId });
					void queryClient.invalidateQueries(trpc.node.cleanupSchedule.pathFilter());
					toast.success("Automatic cleanup removed");
				}}
			/>
		</section>
	);
}
