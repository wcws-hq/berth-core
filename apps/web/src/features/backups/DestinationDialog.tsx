import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	type DestinationFormValues,
	type DestinationKind,
	destinationToForm,
	EMPTY_DESTINATION,
	type ExistingDestination,
	toCreateBody,
	toUpdatePatch,
	validateDestinationForm,
} from "./backup-model";

export interface DestinationRow extends ExistingDestination {
	id: string;
}

export interface DestinationDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Present when editing. The kind of an existing destination cannot change. */
	destination?: DestinationRow;
}

const KINDS = [
	{ value: "local", label: "Local folder on the node" },
	{ value: "s3", label: "S3-compatible storage" },
];

export function DestinationDialog(props: DestinationDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, destination }: DestinationDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = destination !== undefined;
	const [values, setValues] = useState<DestinationFormValues>(
		destination ? destinationToForm(destination) : EMPTY_DESTINATION,
	);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const set = <K extends keyof DestinationFormValues>(key: K, value: DestinationFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));

	const done = (title: string) => {
		void queryClient.invalidateQueries(trpc.backup.destination.pathFilter());
		toast.success(title);
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(apiFieldErrors(apiError(e), "name"));
	const create = useMutation(
		trpc.backup.destination.create.mutationOptions({
			onSuccess: (d) => done(`Destination ${d.name} added`),
			onError,
		}),
	);
	const update = useMutation(
		trpc.backup.destination.update.mutationOptions({
			onSuccess: (d) => done(`Destination ${d.name} updated`),
			onError,
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateDestinationForm(values, editing ? "edit" : "create");
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (destination) {
			const patch = toUpdatePatch(destination, values);
			if (Object.keys(patch).length === 0) return onOpenChange(false);
			update.mutate({ id: destination.id, ...patch });
		} else {
			create.mutate(toCreateBody(values));
		}
	}

	const field = (key: keyof DestinationFormValues) => errors[key] ?? null;
	const text = (key: "name" | "path" | "endpoint" | "region" | "bucket" | "prefix") => ({
		value: values[key],
		disabled: busy,
		onChange: (e: { target: { value: string } }) => set(key, e.target.value),
		autoComplete: "off",
		autoCapitalize: "none" as const,
		spellCheck: false,
	});

	return (
		<DialogContent
			size="lg"
			title={editing ? `Edit ${destination.name}` : "Add a backup destination"}
			description="Backups are encrypted before they leave the node. Credentials are stored encrypted and never shown again."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label="Backup destination"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Name" required error={field("name")}>
						<Input autoFocus placeholder="Nightly offsite" {...text("name")} />
					</Field>
					<Field label="Type" required>
						<Select
							options={KINDS}
							value={values.kind}
							disabled={busy || editing}
							onValueChange={(kind) => set("kind", kind as DestinationKind)}
						/>
					</Field>
				</div>
				{values.kind === "local" ? (
					<Field
						label="Folder"
						required
						error={field("path")}
						helper="A folder inside the node's backup directory, for example nightly/postgres. It is created on first use."
					>
						<Input mono placeholder="nightly/postgres" {...text("path")} />
					</Field>
				) : (
					<>
						<div className="grid gap-4 sm:grid-cols-2">
							<Field label="Bucket" required error={field("bucket")}>
								<Input mono placeholder="acme-backups" {...text("bucket")} />
							</Field>
							<Field label="Region" required error={field("region")}>
								<Input mono placeholder="us-east-1" {...text("region")} />
							</Field>
							<Field
								label="Endpoint"
								error={field("endpoint")}
								helper="Leave empty for AWS S3. Set it for MinIO, R2, Backblaze or Wasabi."
							>
								<Input mono placeholder="https://minio.internal:9000" {...text("endpoint")} />
							</Field>
							<Field
								label="Prefix"
								error={field("prefix")}
								helper="Optional folder inside the bucket."
							>
								<Input mono placeholder="berth/prod" {...text("prefix")} />
							</Field>
							<Field
								label={editing ? "New access key id" : "Access key id"}
								required={!editing}
								error={field("accessKeyId")}
								helper={editing ? "Leave empty to keep the stored key." : undefined}
							>
								<Input
									mono
									autoComplete="off"
									value={values.accessKeyId}
									disabled={busy}
									onChange={(e) => set("accessKeyId", e.target.value)}
								/>
							</Field>
							<Field
								label={editing ? "New secret access key" : "Secret access key"}
								required={!editing}
								error={field("secretAccessKey")}
								helper={editing ? "Leave empty to keep the stored key." : undefined}
							>
								<PasswordInput
									mono
									autoComplete="new-password"
									value={values.secretAccessKey}
									disabled={busy}
									onChange={(e) => set("secretAccessKey", e.target.value)}
								/>
							</Field>
						</div>
						<div className="flex items-start justify-between gap-6">
							<div>
								<label htmlFor="path-style" className="text-[13px] font-medium text-fg">
									Path-style addressing
								</label>
								<p className="mt-0.5 text-xs text-muted">
									Needed by MinIO and most self-hosted stores: requests go to host/bucket instead of
									bucket.host.
								</p>
							</div>
							<Switch
								id="path-style"
								checked={values.forcePathStyle}
								disabled={busy}
								onCheckedChange={(v) => set("forcePathStyle", v)}
							/>
						</div>
					</>
				)}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Add destination"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
