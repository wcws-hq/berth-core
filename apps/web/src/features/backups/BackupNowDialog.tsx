import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { BackupSubjectFields } from "./BackupSubjectFields";
import { destinationSummary } from "./backup-model";
import { useDestinations } from "./use-backup-options";
import { type BackupKind, runBody, type Subject, validateSubject } from "./volume-backup-model";

export interface BackupNowDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Fixes the service (used from a database or service page). */
	serviceId?: string;
	/** Fixes what is backed up. Without it the dialog asks. */
	kind?: BackupKind;
	/** Fixes the volume of a volume backup. */
	volumeName?: string;
}

export function BackupNowDialog(props: BackupNowDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, serviceId, kind, volumeName }: BackupNowDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const destinations = useDestinations();
	const [subject, setSubject] = useState<Subject>({
		kind: kind ?? "database",
		serviceId: serviceId ?? "",
		volumeName: volumeName ?? "",
	});
	const [target, setTarget] = useState("");
	const [errors, setErrors] = useState<{
		serviceId?: string;
		volumeName?: string;
		target?: string;
	}>({});

	const run = useMutation(
		trpc.backup.run.mutationOptions({
			onSuccess: (row) => {
				void queryClient.invalidateQueries(trpc.backup.runs.pathFilter());
				void queryClient.invalidateQueries(trpc.database.list.pathFilter());
				toast.success("Backup started", { description: row.serviceName ?? undefined });
				onOpenChange(false);
			},
		}),
	);

	const only = destinations.items.length === 1 ? destinations.items[0] : undefined;
	const targetId = target !== "" ? target : (only?.id ?? "");

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = {
			...validateSubject(subject),
			...(targetId === "" ? { target: "Pick a destination." } : {}),
		};
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		run.mutate(runBody(subject, targetId));
	}

	return (
		<DialogContent
			title="Back up now"
			description={
				subject.kind === "volume"
					? "Archives the volume on its node, encrypts the archive and uploads it to the destination."
					: "Dumps the database on its node, encrypts the dump and uploads it to the destination."
			}
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label="Back up now">
				{run.isError ? <FormAlert>{apiError(run.error).message}</FormAlert> : null}
				<BackupSubjectFields
					value={subject}
					onChange={(next) => {
						setSubject(next);
						setErrors({});
					}}
					fixed={{
						...(kind ? { kind } : {}),
						...(serviceId ? { serviceId } : {}),
						...(volumeName ? { volumeName } : {}),
					}}
					disabled={run.isPending}
					errors={errors}
				/>
				<Field
					label="Destination"
					required
					error={errors.target ?? null}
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
							placeholder="Where the backup is stored"
							disabled={run.isPending || destinations.items.length === 0}
							value={targetId}
							options={destinations.items.map((d) => ({
								value: d.id,
								label: d.name,
								hint: destinationSummary(d),
							}))}
							onValueChange={setTarget}
						/>
					)}
				</Field>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={run.isPending}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={run.isPending} loadingLabel="Starting">
						Start backup
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
