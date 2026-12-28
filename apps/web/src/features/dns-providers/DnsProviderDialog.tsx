import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { DnsProviderKind } from "@wcws/shared";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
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
	type CredentialValues,
	type DnsProviderDto,
	emptyValues,
	type FormErrors,
	KIND_OPTIONS,
	KIND_SPECS,
	toCreateInput,
	trimValues,
	validateDnsForm,
} from "./dns-provider-model";

export interface DnsProviderDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The provider to edit; null creates a new one. */
	provider: DnsProviderDto | null;
}

export function DnsProviderDialog(props: DnsProviderDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, provider }: DnsProviderDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = provider !== null;
	const [name, setName] = useState(provider?.name ?? "");
	const [kind, setKind] = useState<DnsProviderKind>(provider?.kind ?? "cloudflare");
	const [values, setValues] = useState<CredentialValues>(emptyValues(kind));
	const [replace, setReplace] = useState(!editing);
	const [errors, setErrors] = useState<FormErrors>({});

	const done = (message: string, subject: string) => {
		void queryClient.invalidateQueries(trpc.dnsProvider.pathFilter());
		toast.success(message, { description: subject });
		// The mutation cache would otherwise keep the credentials it was called with.
		setValues(emptyValues(kind));
		onOpenChange(false);
	};
	const create = useMutation(
		trpc.dnsProvider.create.mutationOptions({
			onSuccess: (row) => done("DNS provider added", row.name),
		}),
	);
	const update = useMutation(
		trpc.dnsProvider.update.mutationOptions({
			onSuccess: (row) => done("DNS provider updated", row.name),
		}),
	);
	const active = editing ? update : create;
	const busy = active.isPending;
	const spec = KIND_SPECS[kind];

	const clearError = (key: string) => {
		setErrors((e) => ({ ...e, [key]: "" }));
		if (active.isError) active.reset();
	};

	function submit(e: FormEvent) {
		e.preventDefault();
		const input = { name, kind, values, keepCredentials: editing && !replace };
		const found = validateDnsForm(input);
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		if (provider) {
			update.mutate({
				id: provider.id,
				name: name.trim(),
				...(replace ? { credentials: trimValues(values) } : {}),
			});
			return;
		}
		const payload = toCreateInput(input);
		if (payload) create.mutate(payload);
	}

	return (
		<DialogContent
			size="lg"
			title={editing ? `Edit ${provider.name}` : "Add a DNS provider"}
			description="The credentials are encrypted when stored and are never shown again."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label={editing ? "Edit DNS provider" : "Add DNS provider"}
			>
				{active.isError ? <FormAlert>{apiError(active.error).message}</FormAlert> : null}
				<div className="grid gap-4 sm:grid-cols-2">
					<Field
						label="Provider"
						helper={editing ? "The kind cannot change after creation." : undefined}
					>
						<Select
							options={KIND_OPTIONS}
							value={kind}
							disabled={editing || busy}
							onValueChange={(v) => {
								const next = KIND_OPTIONS.find((o) => o.value === v);
								if (!next) return;
								setKind(next.value);
								setValues(emptyValues(next.value));
								setErrors({});
							}}
						/>
					</Field>
					<Field label="Name" required error={errors.name || null}>
						<Input
							autoFocus
							autoComplete="off"
							placeholder="Production zones"
							value={name}
							disabled={busy}
							onChange={(e) => {
								setName(e.target.value);
								clearError("name");
							}}
						/>
					</Field>
				</div>
				<p className="text-xs leading-relaxed text-muted">
					<span className="font-medium text-fg">Permissions needed. </span>
					{spec.permissions}
				</p>
				{editing ? (
					<div className="flex items-center justify-between gap-4 rounded-lg border px-3.5 py-3">
						<div>
							<label htmlFor="dns-replace" className="text-[13px] font-medium text-fg">
								Replace the credentials
							</label>
							<p className="mt-0.5 text-xs text-muted">
								Stored credentials are write-only. Turn this on to enter new ones; nodes that use
								this provider receive them right away.
							</p>
						</div>
						<Switch
							id="dns-replace"
							checked={replace}
							disabled={busy}
							onCheckedChange={(v) => {
								setReplace(v);
								setValues(emptyValues(kind));
								setErrors({});
							}}
						/>
					</div>
				) : null}
				{replace
					? spec.fields.map((f) => (
							<Field
								key={`${kind}-${f.key}`}
								label={f.label}
								required
								helper={f.helper}
								error={errors[f.key] || null}
							>
								{f.secret ? (
									<PasswordInput
										autoComplete="new-password"
										spellCheck={false}
										placeholder={f.placeholder}
										value={values[f.key] ?? ""}
										disabled={busy}
										onChange={(e) => {
											setValues((v) => ({ ...v, [f.key]: e.target.value }));
											clearError(f.key);
										}}
									/>
								) : (
									<Input
										mono
										autoComplete="off"
										spellCheck={false}
										placeholder={f.placeholder}
										value={values[f.key] ?? ""}
										disabled={busy}
										onChange={(e) => {
											setValues((v) => ({ ...v, [f.key]: e.target.value }));
											clearError(f.key);
										}}
									/>
								)}
							</Field>
						))
					: null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Add provider"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
