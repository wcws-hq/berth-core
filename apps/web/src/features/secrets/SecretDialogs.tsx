import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { createSecretSchema, fieldMessages, secretValueSchema } from "./secret-model";
import { useInvalidateSecrets } from "./use-secrets";

type Errors = Record<string, string>;

function ValueInput({
	value,
	onChange,
	error,
}: {
	value: string;
	onChange: (v: string) => void;
	error?: string | undefined;
}) {
	const [multiline, setMultiline] = useState(false);
	const toggleId = useId();
	return (
		<Field
			label="Value"
			error={error ?? null}
			helper="Stored encrypted. It is never shown again unless someone with reveal permission reveals it, and every reveal is audited."
			labelAside={
				<span className="flex items-center gap-2 text-xs text-muted">
					<label htmlFor={toggleId}>Multi-line</label>
					<Switch id={toggleId} checked={multiline} onCheckedChange={setMultiline} />
				</span>
			}
		>
			{multiline ? (
				<Textarea
					mono
					rows={5}
					value={value}
					autoComplete="off"
					spellCheck={false}
					// the value stays masked while typing, like the single-line input
					className="[-webkit-text-security:disc]"
					onChange={(e) => onChange(e.target.value)}
				/>
			) : (
				<PasswordInput
					mono
					value={value}
					autoComplete="off"
					spellCheck={false}
					onChange={(e) => onChange(e.target.value)}
				/>
			)}
		</Field>
	);
}

export interface CreateSecretDialogProps {
	environmentId: string;
	environmentName?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Prefill, for create-on-the-fly from a picker. */
	initialName?: string;
	onCreated?: (name: string) => void;
}

export function CreateSecretDialog(props: CreateSecretDialogProps) {
	// remount on open so a reopened dialog never shows the previous (secret) value
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <CreateSecretBody {...props} /> : null}
		</Dialog>
	);
}

function CreateSecretBody({
	environmentId,
	environmentName,
	onOpenChange,
	initialName = "",
	onCreated,
}: CreateSecretDialogProps) {
	const trpc = useTRPC();
	const invalidate = useInvalidateSecrets();
	const [name, setName] = useState(initialName);
	const [value, setValue] = useState("");
	const [errors, setErrors] = useState<Errors>({});
	const create = useMutation(
		trpc.secret.create.mutationOptions({
			onSuccess: (row) => {
				void invalidate();
				toast.success("Secret saved", { description: row.name });
				onCreated?.(row.name);
				onOpenChange(false);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		const parsed = createSecretSchema.safeParse({ name, value });
		if (!parsed.success) {
			setErrors(fieldMessages(parsed.error));
			return;
		}
		setErrors({});
		create.mutate({ environmentId, ...parsed.data });
	}

	return (
		<DialogContent
			title="New secret"
			description={
				environmentName
					? `Available to services in ${environmentName}.`
					: "Available to services in this environment."
			}
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field
					label="Name"
					required
					error={errors.name ?? null}
					helper="Services refer to the secret by this name, for example DATABASE_URL."
				>
					<Input
						mono
						value={name}
						autoFocus={initialName === ""}
						autoComplete="off"
						spellCheck={false}
						placeholder="STRIPE_SECRET_KEY"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<ValueInput value={value} onChange={setValue} error={errors.value} />
				{errors[""] ? (
					<p role="alert" className="text-xs text-danger">
						{errors[""]}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={create.isPending}>
						Save secret
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}

export interface UpdateSecretDialogProps {
	secret: { id: string; name: string } | null;
	onOpenChange: (open: boolean) => void;
}

export function UpdateSecretDialog({ secret, onOpenChange }: UpdateSecretDialogProps) {
	return (
		<Dialog open={secret !== null} onOpenChange={onOpenChange}>
			{secret ? <UpdateSecretBody secret={secret} onOpenChange={onOpenChange} /> : null}
		</Dialog>
	);
}

function UpdateSecretBody({
	secret,
	onOpenChange,
}: {
	secret: { id: string; name: string };
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const invalidate = useInvalidateSecrets();
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | undefined>();
	const update = useMutation(
		trpc.secret.update.mutationOptions({
			onSuccess: () => {
				void invalidate();
				toast.success("Secret updated", {
					description: `${secret.name}. Running services pick up the new value on their next deploy.`,
				});
				onOpenChange(false);
			},
			onError: (e) => setError(apiError(e).message),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		const parsed = secretValueSchema.safeParse(value);
		if (!parsed.success) {
			setError(parsed.error.issues[0]?.message);
			return;
		}
		setError(undefined);
		update.mutate({ id: secret.id, value: parsed.data });
	}

	return (
		<DialogContent
			title={`Update ${secret.name}`}
			description="The new value replaces the old one. The old value cannot be recovered."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<ValueInput value={value} onChange={setValue} error={error} />
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={update.isPending}>
						Update secret
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
