import { Copy } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { cloneNameError, cloneNotice, suggestCopyName } from "./clone-model";

export interface CloneServiceDialogProps {
	service: { id: string; name: string; environmentId: string };
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/** The Clone action of the service page: a button (shown when the user may create services) and its dialog. */
export function CloneServiceButton({ service }: { service: CloneServiceDialogProps["service"] }) {
	const can = useCan();
	const [open, setOpen] = useState(false);
	if (!can("service:create")) return null;
	return (
		<>
			<Button
				variant="outline"
				leadingIcon={<Copy className="size-4" />}
				onClick={() => setOpen(true)}
			>
				Clone
			</Button>
			<CloneServiceDialog service={service} open={open} onOpenChange={setOpen} />
		</>
	);
}

function CloneServiceDialog(props: CloneServiceDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <CloneServiceBody {...props} /> : null}
		</Dialog>
	);
}

function CloneServiceBody({ service, onOpenChange }: CloneServiceDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const environments = useQuery(trpc.environment.list.queryOptions({ limit: 200 }));
	const projects = useQuery(trpc.project.list.queryOptions({ limit: 200 }));
	const [target, setTarget] = useState(service.environmentId);
	const [name, setName] = useState<string | null>(null);
	const [allowMissing, setAllowMissing] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const existing = useQuery(trpc.service.list.queryOptions({ environmentId: target, limit: 200 }));
	const taken = useMemo(() => (existing.data?.items ?? []).map((s) => s.name), [existing.data]);
	// Until the user types, the name follows the target environment so it is always a free one.
	const chosenName = name ?? suggestCopyName(service.name, taken);
	const nameError = existing.data ? cloneNameError(chosenName, taken) : null;
	const crossEnvironment = target !== service.environmentId;

	const projectName = new Map((projects.data?.items ?? []).map((p) => [p.id, p.name]));
	const options = (environments.data?.items ?? []).map((e) => ({
		value: e.id,
		label: `${projectName.get(e.projectId) ?? "Project"} / ${e.name}`,
	}));
	const targetEnvironment = environments.data?.items.find((e) => e.id === target);

	const clone = useMutation(
		trpc.service.clone.mutationOptions({
			onSuccess: (copy) => {
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				toast.success("Service cloned", { description: copy.name });
			},
			onError: (e) => setError(apiError(e).message),
		}),
	);

	if (clone.data) {
		const copy = clone.data;
		const notice = cloneNotice(copy);
		return (
			<DialogContent
				title={`Cloned as ${copy.name}`}
				description="The copy starts at revision 1 and is not deployed."
			>
				<div className="flex flex-col gap-3 text-[13px]">
					{notice.lines.length === 0 ? (
						<p className="text-muted">
							Everything was copied as it is. Deploy it when you are ready.
						</p>
					) : (
						<ul className="flex flex-col gap-2" aria-label="What changed in the copy">
							{notice.lines.map((line) => (
								<li key={line} className="rounded-md border border-line p-2.5 text-xs text-muted">
									{line}
								</li>
							))}
						</ul>
					)}
					<p className="text-xs text-faint">
						Volumes of the copy are empty: data is never copied. Secret values are not copied
						either.
					</p>
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Close</Button>
					</DialogClose>
					<Button
						variant="primary"
						onClick={() => {
							onOpenChange(false);
							const projectId = targetEnvironment?.projectId;
							if (projectId) void navigate(`/projects/${projectId}/services/${copy.id}`);
						}}
					>
						Open service
					</Button>
				</DialogFooter>
			</DialogContent>
		);
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		if (nameError) return;
		setError(null);
		clone.mutate({
			id: service.id,
			name: chosenName,
			...(crossEnvironment ? { targetEnvironmentId: target } : {}),
			allowMissingSecrets: crossEnvironment && allowMissing,
		});
	}

	return (
		<DialogContent
			title={`Clone ${service.name}`}
			description="Copies the configuration into a new service. Nothing is deployed."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field label="Name" required error={nameError}>
					<Input
						value={chosenName}
						autoFocus
						autoComplete="off"
						mono
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field
					label="Environment"
					helper="Secrets are per environment. Hostnames already in use get a -copy suffix."
				>
					<Select
						options={
							options.length > 0 ? options : [{ value: target, label: "Current environment" }]
						}
						value={target}
						onValueChange={(v) => {
							setTarget(v);
							setName(null);
						}}
					/>
				</Field>
				{crossEnvironment ? (
					<div className="flex items-start gap-3">
						<Switch
							id="clone-allow-missing"
							checked={allowMissing}
							onCheckedChange={setAllowMissing}
						/>
						<label htmlFor="clone-allow-missing" className="text-[13px] leading-5 text-fg">
							Clone even if secrets are missing there
							<span className="block text-xs text-muted">
								Secret values are never copied. The service is created, and you create the secrets
								it names before deploying.
							</span>
						</label>
					</div>
				) : null}
				{error ? (
					<p role="alert" className="text-xs text-danger">
						{error}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button
						type="submit"
						variant="primary"
						loading={clone.isPending}
						disabled={nameError !== null || existing.isPending}
					>
						Clone service
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
