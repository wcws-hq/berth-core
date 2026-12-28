import { CheckCircle, Plus, Trash, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { roleOptions } from "@/features/settings/members-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input, Textarea } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	EMPTY_FORM,
	formFromProvider,
	needsSecretAgain,
	type SsoFormErrors,
	type SsoFormValues,
	type SsoProviderDto,
	toCreateInput,
	toUpdateInput,
	validateSsoForm,
} from "./sso-admin-model";

export interface SsoProviderDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The provider to edit; null creates a new one. */
	provider: SsoProviderDto | null;
	redirectUri: string;
}

export function SsoProviderDialog(props: SsoProviderDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

let rowCounter = 0;
const newRid = (): string => `map${++rowCounter}`;

function useRoleChoices(current: string[]) {
	const trpc = useTRPC();
	const can = useCan();
	const roles = useQuery({
		...trpc.role.list.queryOptions({ limit: 200 }),
		enabled: can("role:read"),
	});
	const custom = roles.data?.items.map((r) => ({ id: r.id, name: r.name })) ?? [];
	// `null` as the actor's role keeps `owner` out: a provider can never hand it out.
	const options = roleOptions(custom, null);
	for (const value of current) {
		if (value !== "" && !options.some((o) => o.value === value)) {
			options.push({ value, label: value, hint: "Unlisted" });
		}
	}
	return options;
}

function Body({ onOpenChange, provider, redirectUri }: SsoProviderDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [values, setValues] = useState<SsoFormValues>(
		provider ? formFromProvider(provider, newRid) : EMPTY_FORM,
	);
	const [errors, setErrors] = useState<SsoFormErrors>({});
	const roleChoices = useRoleChoices([values.defaultRole, ...values.mappings.map((m) => m.role)]);

	const finish = (message: string, subject: string) => {
		void queryClient.invalidateQueries(trpc.sso.pathFilter());
		toast.success(message, { description: subject });
		setValues(EMPTY_FORM);
		onOpenChange(false);
	};
	const create = useMutation(
		trpc.sso.create.mutationOptions({ onSuccess: (row) => finish("Provider added", row.name) }),
	);
	const update = useMutation(
		trpc.sso.update.mutationOptions({ onSuccess: (row) => finish("Provider updated", row.name) }),
	);
	const test = useMutation(trpc.sso.test.mutationOptions());
	const active = provider ? update : create;
	const busy = active.isPending;
	const secretAgain = provider ? needsSecretAgain(provider, values) : false;

	const set = <K extends keyof SsoFormValues>(key: K, value: SsoFormValues[K]) => {
		setValues((v) => ({ ...v, [key]: value }));
		setErrors((e) => ({ ...e, [key]: undefined }));
		if (active.isError) active.reset();
		if (key === "issuer" && test.data) test.reset();
	};

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateSsoForm(values, {
			creating: provider === null,
			secretRequired: secretAgain,
		});
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		if (provider) update.mutate(toUpdateInput(provider, values));
		else create.mutate(toCreateInput(values));
	}

	function runTest() {
		// A saved provider with an unchanged issuer is tested by id, which also checks the pinned token host.
		if (provider && values.issuer.trim() === provider.issuer) test.mutate({ id: provider.id });
		else test.mutate({ issuer: values.issuer.trim() });
	}

	const testing = test.isPending;
	return (
		<DialogContent
			size="lg"
			title={provider ? `Edit ${provider.name}` : "Add an identity provider"}
			description="Any OpenID Connect provider works: Keycloak, Authentik, Okta, Entra ID, Google Workspace. The client secret is encrypted when stored and never shown again."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label={provider ? "Edit identity provider" : "Add identity provider"}
			>
				<div className="-mx-1 flex max-h-[min(60dvh,36rem)] flex-col gap-4 overflow-y-auto px-1 py-0.5">
					{active.isError ? <FormAlert>{apiError(active.error).message}</FormAlert> : null}
					<Field
						label="Name"
						required
						error={errors.name ?? null}
						helper="Shown on the sign-in button."
					>
						<Input
							autoFocus
							autoComplete="off"
							placeholder="Halloran Supply SSO"
							value={values.name}
							disabled={busy}
							onChange={(e) => set("name", e.target.value)}
						/>
					</Field>
					<Field
						label="Issuer URL"
						required
						error={errors.issuer ?? null}
						helper="The address that serves /.well-known/openid-configuration."
					>
						<Input
							mono
							autoComplete="off"
							spellCheck={false}
							autoCapitalize="none"
							placeholder="https://login.halloran.supply/realms/ops"
							value={values.issuer}
							disabled={busy}
							onChange={(e) => set("issuer", e.target.value)}
						/>
					</Field>
					<div className="flex flex-wrap items-center gap-3">
						<Button
							size="sm"
							variant="outline"
							loading={testing}
							loadingLabel="Checking"
							disabled={busy || values.issuer.trim() === ""}
							onClick={runTest}
						>
							Test discovery
						</Button>
						{test.data ? (
							<p
								role="status"
								className={`flex min-w-0 items-start gap-1.5 text-xs leading-relaxed ${test.data.ok ? "text-success" : "text-danger"}`}
							>
								{test.data.ok ? (
									<CheckCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
								) : (
									<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
								)}
								<span>{test.data.message}</span>
							</p>
						) : null}
						{test.isError ? (
							<p role="alert" className="text-xs text-danger">
								{apiError(test.error).message}
							</p>
						) : null}
					</div>
					<div className="grid gap-4 sm:grid-cols-2">
						<Field label="Client ID" required error={errors.clientId ?? null}>
							<Input
								mono
								autoComplete="off"
								spellCheck={false}
								value={values.clientId}
								disabled={busy}
								onChange={(e) => set("clientId", e.target.value)}
							/>
						</Field>
						<Field
							label="Client secret"
							required={provider === null || secretAgain}
							error={errors.clientSecret ?? null}
							helper={
								provider
									? secretAgain
										? "Enter it again: the secret is tied to the issuer and client ID."
										: "Leave empty to keep the stored secret."
									: undefined
							}
						>
							<PasswordInput
								autoComplete="new-password"
								spellCheck={false}
								placeholder={provider ? "Stored, not shown" : undefined}
								value={values.clientSecret}
								disabled={busy}
								onChange={(e) => set("clientSecret", e.target.value)}
							/>
						</Field>
					</div>
					<p className="text-xs leading-relaxed text-muted">
						Register this redirect URI at the provider:
						<span className="num mt-1 block break-all text-fg">{redirectUri}</span>
					</p>
					<Field
						label="Allowed email domains"
						required
						error={errors.allowedDomains ?? null}
						helper="One per line. Only people whose verified email ends in one of these can sign in."
					>
						<Textarea
							mono
							rows={2}
							spellCheck={false}
							autoCapitalize="none"
							placeholder="halloran.supply"
							value={values.allowedDomains}
							disabled={busy}
							onChange={(e) => set("allowedDomains", e.target.value)}
						/>
					</Field>
					<div className="grid gap-4 sm:grid-cols-2">
						<Field
							label="Default role"
							required
							error={errors.defaultRole ?? null}
							helper="Given to new people when no group matches. Owner is never available here."
						>
							<Select
								options={roleChoices}
								value={values.defaultRole}
								disabled={busy}
								onValueChange={(v) => set("defaultRole", v)}
							/>
						</Field>
						<Field
							label="Scopes"
							error={errors.scopes ?? null}
							helper="openid is always requested."
						>
							<Input
								mono
								autoComplete="off"
								spellCheck={false}
								value={values.scopes}
								disabled={busy}
								onChange={(e) => set("scopes", e.target.value)}
							/>
						</Field>
					</div>
					<fieldset className="m-0 flex flex-col gap-3 border-0 border-t p-0 pt-4">
						<legend className="sr-only">Group to role mapping</legend>
						<div>
							<h3 className="text-[13px] font-medium text-fg">Group to role mapping</h3>
							<p className="mt-0.5 text-xs leading-relaxed text-muted">
								The first row whose group the person has in the provider's groups claim decides
								their role at every sign-in. Without a match they get the default role.
							</p>
						</div>
						<Field label="Groups claim" error={errors.groupsClaim ?? null}>
							<Input
								mono
								autoComplete="off"
								spellCheck={false}
								value={values.groupsClaim}
								disabled={busy}
								onChange={(e) => set("groupsClaim", e.target.value)}
							/>
						</Field>
						{values.mappings.map((m, i) => (
							<div
								key={m.rid}
								className="grid grid-cols-[minmax(0,1fr)_9rem_1.75rem] items-center gap-2"
							>
								<Input
									mono
									aria-label={`Mapping ${i + 1} group`}
									placeholder="berth-admins"
									autoComplete="off"
									spellCheck={false}
									value={m.group}
									disabled={busy}
									onChange={(e) =>
										set(
											"mappings",
											values.mappings.map((r) =>
												r.rid === m.rid ? { ...r, group: e.target.value } : r,
											),
										)
									}
								/>
								<Select
									options={roleChoices}
									value={m.role}
									placeholder="Role"
									disabled={busy}
									onValueChange={(v) =>
										set(
											"mappings",
											values.mappings.map((r) => (r.rid === m.rid ? { ...r, role: v } : r)),
										)
									}
								/>
								<IconButton
									label={`Remove mapping ${i + 1}`}
									icon={<Trash />}
									size="sm"
									disabled={busy}
									onClick={() =>
										set(
											"mappings",
											values.mappings.filter((r) => r.rid !== m.rid),
										)
									}
								/>
							</div>
						))}
						{errors.mappings ? <p className="text-xs text-danger">{errors.mappings}</p> : null}
						<div>
							<Button
								size="sm"
								variant="outline"
								leadingIcon={<Plus className="size-3.5" />}
								disabled={busy}
								onClick={() =>
									set("mappings", [
										...values.mappings,
										{ rid: newRid(), group: "", role: "developer" },
									])
								}
							>
								Add mapping
							</Button>
						</div>
					</fieldset>
					<div className="flex items-center justify-between gap-4 rounded-lg border px-3.5 py-3">
						<div>
							<label htmlFor="sso-enabled" className="text-[13px] font-medium text-fg">
								Enabled
							</label>
							<p className="mt-0.5 text-xs text-muted">
								A disabled provider has no button on the sign-in page.
							</p>
						</div>
						<Switch
							id="sso-enabled"
							checked={values.enabled}
							disabled={busy}
							onCheckedChange={(v) => set("enabled", v)}
						/>
					</div>
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						type="submit"
						variant="primary"
						loading={busy}
						loadingLabel="Checking the provider"
					>
						{provider ? "Save changes" : "Add provider"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
