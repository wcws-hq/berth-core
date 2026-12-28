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
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Select } from "@/ui/select";
import { GithubAppPanel } from "./GithubAppPanel";
import {
	GIT_KIND_INFO,
	GIT_KINDS,
	type GitFormValues,
	type GitKind,
	gitCreateInput,
	validateGitForm,
} from "./git-model";
import type { ConnectMode } from "./github-app-model";

const KIND_OPTIONS = GIT_KINDS.map((k) => ({ value: k, label: GIT_KIND_INFO[k].label }));

export interface GitProviderDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called with the new provider's id once the token was accepted, so the caller can open it. */
	onCreated: (id: string) => void;
}

export function GitProviderDialog(props: GitProviderDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, onCreated }: GitProviderDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [values, setValues] = useState<GitFormValues>({
		name: "",
		kind: "github",
		baseUrl: "",
		username: "",
		token: "",
	});
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const [connected, setConnected] = useState<{ id: string; account: string; kind: GitKind } | null>(
		null,
	);
	const info = GIT_KIND_INFO[values.kind];
	const [mode, setMode] = useState<ConnectMode>("app");
	const set = (key: keyof GitFormValues, value: string) =>
		setValues((v) => ({ ...v, [key]: value }));

	const create = useMutation(
		trpc.gitProvider.create.mutationOptions({
			onSuccess: (row) => {
				void queryClient.invalidateQueries(trpc.gitProvider.pathFilter());
				setConnected({ id: row.id, account: row.account, kind: row.kind });
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateGitForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		create.mutate(gitCreateInput(values));
	}

	if (connected) {
		return (
			<DialogContent
				title="Provider connected"
				description="The token was accepted and is stored encrypted."
			>
				<div className="flex flex-col gap-4">
					<FormAlert tone="success">
						{connected.kind === "generic" ? (
							"The server is reachable and the token is stored."
						) : (
							<>
								Signed in as <span className="num">{connected.account}</span>
							</>
						)}
					</FormAlert>
					<p className="text-[13px] leading-relaxed text-muted">
						Next, copy the webhook address and secret into the repository settings so pushes and
						pull requests reach this control plane.
					</p>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="ghost">Later</Button>
						</DialogClose>
						<Button
							variant="primary"
							onClick={() => {
								onOpenChange(false);
								onCreated(connected.id);
							}}
						>
							Set up webhook
						</Button>
					</DialogFooter>
				</div>
			</DialogContent>
		);
	}

	const picker = (
		<RadioGroup
			aria-label="How to connect"
			value={mode}
			onValueChange={(v) => setMode(v as ConnectMode)}
			className="gap-3"
		>
			<RadioItem
				value="app"
				label="GitHub App (recommended)"
				description="One click. Berth creates the app, you pick the repositories, and webhooks work without any setup."
			/>
			<RadioItem
				value="token"
				label="Access token"
				description="Paste a token. Works with GitHub, GitLab, Gitea, Bitbucket and generic servers. Webhooks are added by hand."
			/>
		</RadioGroup>
	);
	if (mode === "app") {
		return (
			<DialogContent
				size="lg"
				title="Connect a Git provider"
				description="Choose how Berth should reach your repositories."
			>
				<div className="flex flex-col gap-5">
					{picker}
					<GithubAppPanel />
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="ghost">Cancel</Button>
						</DialogClose>
					</DialogFooter>
				</div>
			</DialogContent>
		);
	}

	const showUsername = info.usernameRequired || values.kind === "generic";
	return (
		<DialogContent
			size="lg"
			title="Connect a Git provider"
			description="The token is checked against the provider first. Nothing is saved if it is refused."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label="Git provider">
				{picker}
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Provider" required>
						<Select
							options={KIND_OPTIONS}
							value={values.kind}
							disabled={create.isPending}
							onValueChange={(v) => set("kind", v as GitKind)}
						/>
					</Field>
					<Field label="Name" required error={errors.name ?? null}>
						<Input
							autoFocus
							autoComplete="off"
							placeholder={`${info.label} (engineering)`}
							value={values.name}
							disabled={create.isPending}
							onChange={(e) => set("name", e.target.value)}
						/>
					</Field>
				</div>
				{info.baseUrl !== "none" ? (
					<Field
						label="Server address"
						required={info.baseUrl === "required"}
						error={errors.baseUrl ?? null}
						helper={
							info.baseUrl === "optional"
								? "Only for self-hosted servers. Leave empty for the hosted service."
								: undefined
						}
					>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							placeholder={info.baseUrlPlaceholder}
							value={values.baseUrl}
							disabled={create.isPending}
							onChange={(e) => set("baseUrl", e.target.value)}
						/>
					</Field>
				) : null}
				{showUsername ? (
					<Field
						label="Username"
						required={info.usernameRequired}
						error={errors.username ?? null}
						helper={info.usernameRequired ? undefined : "Optional. Defaults to git."}
					>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							value={values.username}
							disabled={create.isPending}
							onChange={(e) => set("username", e.target.value)}
						/>
					</Field>
				) : null}
				<Field
					label={info.tokenLabel}
					required
					error={errors.token ?? null}
					helper={info.tokenHelper}
				>
					<PasswordInput
						mono
						autoComplete="new-password"
						value={values.token}
						disabled={create.isPending}
						onChange={(e) => set("token", e.target.value)}
					/>
				</Field>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={create.isPending}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						type="submit"
						variant="primary"
						loading={create.isPending}
						loadingLabel="Checking token"
					>
						Validate and connect
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
