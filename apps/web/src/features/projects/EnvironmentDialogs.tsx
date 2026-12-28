import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useCan } from "@/features/org/use-me";
import { summarizeEnvironmentClone } from "@/features/services/clone-model";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";

type PodSecurity = "restricted" | "baseline";

export interface EnvironmentLike {
	id: string;
	name: string;
	podSecurity: PodSecurity;
}

export interface EnvironmentDialogProps {
	projectId: string;
	/** Present when renaming or editing; absent when creating. */
	environment?: EnvironmentLike;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSaved?: (environmentId: string) => void;
	suggestedName?: string;
}

export function EnvironmentDialog(props: EnvironmentDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <EnvironmentBody {...props} /> : null}
		</Dialog>
	);
}

function EnvironmentBody({
	projectId,
	environment,
	onOpenChange,
	onSaved,
	suggestedName = "",
}: EnvironmentDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [name, setName] = useState(environment?.name ?? suggestedName);
	const [podSecurity, setPodSecurity] = useState<PodSecurity>(
		environment?.podSecurity ?? "restricted",
	);
	const [errors, setErrors] = useState<Record<string, string>>({});

	const done = (id: string, message: string) => {
		void queryClient.invalidateQueries(trpc.environment.pathFilter());
		void queryClient.invalidateQueries(trpc.project.pathFilter());
		toast.success(message, { description: name.trim() });
		onSaved?.(id);
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(apiFieldErrors(apiError(e), "name"));
	const create = useMutation(
		trpc.environment.create.mutationOptions({
			onSuccess: (env) => done(env.id, "Environment created"),
			onError,
		}),
	);
	const update = useMutation(
		trpc.environment.update.mutationOptions({
			onSuccess: (env) => done(env.id, "Environment updated"),
			onError,
		}),
	);
	const pending = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		if (name.trim() === "") {
			setErrors({ name: "Give the environment a name." });
			return;
		}
		setErrors({});
		if (environment) update.mutate({ id: environment.id, name: name.trim(), podSecurity });
		else create.mutate({ projectId, name: name.trim(), podSecurity });
	}

	return (
		<DialogContent
			title={environment ? "Edit environment" : "New environment"}
			description={
				environment
					? "Renaming does not change container or namespace names."
					: "Each environment has its own services, secrets and network boundary."
			}
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						value={name}
						autoFocus
						autoComplete="off"
						placeholder="production"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field
					label="Pod security profile"
					error={errors.podSecurity ?? null}
					helper="Restricted rejects privileged workloads. Baseline relaxes that and must be allowed by the organization policy."
				>
					<Select
						options={[
							{ value: "restricted", label: "Restricted" },
							{ value: "baseline", label: "Baseline" },
						]}
						value={podSecurity}
						onValueChange={(v) => setPodSecurity(v === "baseline" ? "baseline" : "restricted")}
					/>
				</Field>
				{errors[""] ? (
					<p role="alert" className="text-xs text-danger">
						{errors[""]}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={pending}>
						{environment ? "Save changes" : "Create environment"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}

export interface EditProjectDialogProps {
	project: { id: string; name: string; description: string };
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function EditProjectDialog(props: EditProjectDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <EditProjectBody {...props} /> : null}
		</Dialog>
	);
}

function EditProjectBody({ project, onOpenChange }: EditProjectDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [name, setName] = useState(project.name);
	const [description, setDescription] = useState(project.description);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const update = useMutation(
		trpc.project.update.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				toast.success("Project updated", { description: name.trim() });
				onOpenChange(false);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e))),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		if (name.trim() === "") {
			setErrors({ name: "Give the project a name." });
			return;
		}
		setErrors({});
		update.mutate({ id: project.id, name: name.trim(), description: description.trim() });
	}

	return (
		<DialogContent title="Edit project" description="The slug is permanent and stays the same.">
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						value={name}
						autoFocus
						autoComplete="off"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field label="Description" error={errors.description ?? null}>
					<Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
				</Field>
				{errors[""] ? (
					<p role="alert" className="text-xs text-danger">
						{errors[""]}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={update.isPending}>
						Save changes
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}

export interface CloneEnvironmentDialogProps {
	environment: { id: string; name: string };
	projectId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called with the new environment when the user chooses to open it. */
	onOpen: (environmentId: string, projectId: string) => void;
}

/** Copy an environment, optionally into another project, with or without its services. Nothing is deployed. */
export function CloneEnvironmentDialog(props: CloneEnvironmentDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <CloneEnvironmentBody {...props} /> : null}
		</Dialog>
	);
}

function CloneEnvironmentBody({
	environment,
	projectId,
	onOpenChange,
	onOpen,
}: CloneEnvironmentDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const canCopyServices = can("service:create");
	const projects = useQuery(trpc.project.list.queryOptions({ limit: 200 }));
	const [name, setName] = useState(`${environment.name} copy`);
	const [target, setTarget] = useState(projectId);
	// Copying services is the default; `null` means the user has not chosen, so permissions that load late still apply.
	const [choice, setChoice] = useState<boolean | null>(null);
	const includeServices = canCopyServices && (choice ?? true);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const clone = useMutation(
		trpc.environment.clone.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.environment.pathFilter());
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);

	const projectOptions = (projects.data?.items ?? []).map((p) => ({ value: p.id, label: p.name }));

	if (clone.data) {
		const created = clone.data;
		const summary = summarizeEnvironmentClone(created.services);
		return (
			<DialogContent
				title={`Created ${created.environment.name}`}
				description={
					summary.services === 0
						? "The environment is empty."
						: `${summary.services} service${summary.services === 1 ? "" : "s"} copied. Nothing was deployed.`
				}
			>
				<div className="flex flex-col gap-4 text-[13px]">
					{summary.attention.length === 0 ? (
						<p className="text-muted">
							{summary.services === 0
								? "Add services to it, or copy them from another environment."
								: "Every service is ready to deploy."}
						</p>
					) : (
						<ul className="flex flex-col gap-3" aria-label="Services that need attention">
							{summary.attention.map((s) => (
								<li key={s.name} className="rounded-md border border-line p-3">
									<p className="font-medium text-fg">{s.name}</p>
									<ul className="mt-1.5 flex flex-col gap-1 text-xs text-muted">
										{s.lines.map((line) => (
											<li key={line}>{line}</li>
										))}
									</ul>
								</li>
							))}
						</ul>
					)}
					{summary.missingSecrets.length > 0 ? (
						<p className="text-xs text-muted">
							Secret values are never copied. Create{" "}
							<span className="num text-fg">{summary.missingSecrets.join(", ")}</span> in the new
							environment, then deploy each service.
						</p>
					) : null}
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Close</Button>
					</DialogClose>
					<Button
						variant="primary"
						onClick={() => {
							onOpenChange(false);
							onOpen(created.environment.id, created.environment.projectId);
						}}
					>
						Open environment
					</Button>
				</DialogFooter>
			</DialogContent>
		);
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		if (name.trim() === "") {
			setErrors({ name: "Give the new environment a name." });
			return;
		}
		setErrors({});
		clone.mutate({
			id: environment.id,
			name: name.trim(),
			projectId: target,
			includeServices,
		});
	}

	return (
		<DialogContent
			title={`Clone ${environment.name}`}
			description="Creates a new environment with the same pod security profile."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						value={name}
						autoFocus
						autoComplete="off"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				{projectOptions.length > 1 ? (
					<Field label="Project" error={errors.projectId ?? null}>
						<Select options={projectOptions} value={target} onValueChange={setTarget} />
					</Field>
				) : null}
				<div className="flex items-start gap-3">
					<Switch
						id="clone-env-services"
						checked={includeServices}
						disabled={!canCopyServices}
						onCheckedChange={setChoice}
					/>
					<label htmlFor="clone-env-services" className="text-[13px] leading-5 text-fg">
						Copy the services
						<span className="block text-xs text-muted">
							{canCopyServices
								? "Configuration only. Secret values, deployments and volume data are not copied, and nothing is deployed. Domains already in use get a -copy suffix."
								: "You need permission to create services to copy them."}
						</span>
					</label>
				</div>
				{errors[""] ? (
					<p role="alert" className="text-xs text-danger">
						{errors[""]}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={clone.isPending}>
						Clone environment
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
