import { Info } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { toast } from "@/ui/toast";
import {
	localHostHint,
	normalizeRegistryHost,
	type RegistryFormErrors,
	type RegistryFormValues,
	registryPatch,
	validateRegistryForm,
} from "./registry-model";
import { useAllowLocalRegistries } from "./use-org-policy";

export interface RegistryRow {
	id: string;
	name: string;
	host: string;
	username: string;
}

export interface RegistryDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Present when editing. */
	registry?: RegistryRow;
}

export function RegistryDialog(props: RegistryDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function LocalHostNotice({ host }: { host: string }) {
	const can = useCan();
	const hint = localHostHint(host, useAllowLocalRegistries());
	if (hint === "none") return null;
	const policyLink = can("settings:read") ? (
		<Link to="/settings/policy" className="text-accent underline-offset-4 hover:underline">
			Policy settings
		</Link>
	) : (
		"the organization policy"
	);
	return (
		<div
			className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed ${
				hint === "blocked"
					? "border-warn/30 bg-warn-soft text-warn"
					: "border-line-strong text-muted"
			}`}
		>
			<Info aria-hidden className="mt-0.5 size-4 shrink-0" />
			<p>
				{hint === "blocked" ? (
					<>
						This is a local registry and the organization policy does not allow those, so saving and
						testing will be refused. Turn on "Allow local registries" in {policyLink}.
					</>
				) : hint === "allowed" ? (
					<>Local registries are allowed by the organization policy, so this host can be tested.</>
				) : (
					<>Local registries must be allowed by {policyLink} before they can be saved or tested.</>
				)}
			</p>
		</div>
	);
}

type TestState =
	| { kind: "idle" }
	| { kind: "ok"; message: string }
	| { kind: "failed"; message: string };

function Body({ onOpenChange, registry }: RegistryDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = registry !== undefined;
	const [values, setValues] = useState<RegistryFormValues>({
		name: registry?.name ?? "",
		host: registry?.host ?? "",
		username: registry?.username ?? "",
		password: "",
	});
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const [test, setTest] = useState<TestState>({ kind: "idle" });
	const set = (key: keyof RegistryFormValues, value: string) => {
		setValues((v) => ({ ...v, [key]: value }));
		setTest({ kind: "idle" });
	};

	const done = () => {
		void queryClient.invalidateQueries(trpc.registry.pathFilter());
		onOpenChange(false);
	};
	const create = useMutation(
		trpc.registry.create.mutationOptions({
			onSuccess: (row) => {
				toast.success("Registry added", { description: row.host });
				done();
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);
	const update = useMutation(
		trpc.registry.update.mutationOptions({
			onSuccess: (row) => {
				toast.success("Registry updated", { description: row.host });
				done();
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);
	const testMutation = useMutation(trpc.registry.test.mutationOptions());

	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateRegistryForm(values, editing ? "edit" : "create");
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (registry) {
			const patch = registryPatch(registry, values);
			if (Object.keys(patch).length === 0) {
				onOpenChange(false);
				return;
			}
			update.mutate({ id: registry.id, ...patch });
		} else {
			create.mutate({
				name: values.name.trim(),
				host: normalizeRegistryHost(values.host),
				username: values.username,
				password: values.password,
			});
		}
	}

	async function runTest() {
		setTest({ kind: "idle" });
		const found = validateRegistryForm(values, "edit");
		const unchangedLogin =
			registry !== undefined &&
			normalizeRegistryHost(values.host) === registry.host &&
			values.username === registry.username;
		// Saved credentials are tested by id so an unchanged password never leaves the server.
		const useStored = registry !== undefined && values.password === "" && unchangedLogin;
		const needed: RegistryFormErrors = {
			...(found.host ? { host: found.host } : {}),
			...(found.username ? { username: found.username } : {}),
			...(!useStored && values.password === ""
				? { password: "Enter the password to test these credentials." }
				: {}),
		};
		if (Object.keys(needed).length > 0) {
			setErrors(needed);
			return;
		}
		setErrors({});
		try {
			const result = await testMutation.mutateAsync(
				useStored && registry
					? { id: registry.id }
					: {
							host: normalizeRegistryHost(values.host),
							username: values.username,
							password: values.password,
						},
			);
			setTest({ kind: result.ok ? "ok" : "failed", message: result.message });
		} catch (e) {
			setTest({ kind: "failed", message: apiError(e).message });
		}
	}

	return (
		<DialogContent
			size="lg"
			title={editing ? `Edit ${registry.name}` : "Add a registry"}
			description="Credentials are encrypted and never shown again. Services pull private images with them."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label="Registry">
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Name" required error={errors.name ?? null}>
						<Input
							autoFocus
							autoComplete="off"
							placeholder="GitHub container registry"
							value={values.name}
							disabled={busy}
							onChange={(e) => set("name", e.target.value)}
						/>
					</Field>
					<Field
						label="Host"
						required
						error={errors.host ?? null}
						helper="Host and optional port, no scheme."
					>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							placeholder="ghcr.io"
							value={values.host}
							disabled={busy}
							onChange={(e) => set("host", e.target.value)}
						/>
					</Field>
					<Field label="Username" required error={errors.username ?? null}>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							placeholder="deploy-bot"
							value={values.username}
							disabled={busy}
							onChange={(e) => set("username", e.target.value)}
						/>
					</Field>
					<Field
						label={editing ? "New password or token" : "Password or token"}
						required={!editing}
						error={errors.password ?? null}
						helper={editing ? "Leave empty to keep the stored password." : undefined}
					>
						<PasswordInput
							mono
							autoComplete="new-password"
							value={values.password}
							disabled={busy}
							onChange={(e) => set("password", e.target.value)}
						/>
					</Field>
				</div>
				<LocalHostNotice host={values.host} />
				{test.kind === "ok" ? (
					<FormAlert tone="success">{test.message}</FormAlert>
				) : test.kind === "failed" ? (
					<FormAlert>{test.message}</FormAlert>
				) : null}
				<DialogFooter>
					<Button
						variant="outline"
						className="mr-auto"
						loading={testMutation.isPending}
						loadingLabel="Testing"
						disabled={busy}
						onClick={() => void runTest()}
					>
						Test connection
					</Button>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Add registry"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
