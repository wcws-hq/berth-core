import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { type FormEvent, useCallback, useRef, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { DeployProgress } from "./DeployProgress";
import { TargetFields } from "./TargetFields";
import {
	type AttemptKeys,
	buildDeployRequest,
	type DeployFormErrors,
	type DeployFormValues,
	keyForAttempt,
	requestSignature,
	validateDeployForm,
} from "./template-model";

type TemplateView = inferRouterOutputs<AppRouter>["template"]["get"];
type DeployResult = inferRouterOutputs<AppRouter>["template"]["deploy"];

export interface DeployDialogProps {
	template: TemplateView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function DeployDialog(props: DeployDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

const EMPTY: DeployFormValues = {
	projectId: "",
	environmentId: "",
	nodeId: "",
	baseDomain: "",
	customHosts: false,
	hosts: {},
	namePrefix: "",
};

function Body({ template, onOpenChange }: DeployDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [values, setValues] = useState<DeployFormValues>(EMPTY);
	const [errors, setErrors] = useState<DeployFormErrors>({});
	const [result, setResult] = useState<DeployResult | null>(null);
	const attempt = useRef<AttemptKeys>({ current: null });
	const set = useCallback(
		(patch: Partial<DeployFormValues>) => setValues((v) => ({ ...v, ...patch })),
		[],
	);

	const policy = useQuery(
		trpc.settings.get.queryOptions(undefined, { enabled: can("settings:read") }),
	);
	const orgBase = policy.data?.baseDomain ?? null;

	const deploy = useMutation(
		trpc.template.deploy.mutationOptions({
			onSuccess: (data) => {
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.deployment.pathFilter());
				toast.success(`${template.name} is deploying`);
				setResult(data);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e))),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateDeployForm(values, template.domainSlots);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		const draft = buildDeployRequest(template.id, values, "");
		const key = keyForAttempt(attempt.current, requestSignature(draft));
		deploy.mutate({ ...draft, idempotencyKey: key });
	}

	if (result) {
		return (
			<DialogContent
				size="lg"
				title={`Deploying ${template.name}`}
				description="Services start in dependency order. You can close this and follow them from the project."
			>
				<DeployProgress
					projectId={values.projectId}
					environmentId={values.environmentId}
					services={result.services}
					queued={result.deployments}
					notes={result.notes}
					secretNames={result.secretNames}
					replayed={result.replayed}
					onClose={() => onOpenChange(false)}
				/>
			</DialogContent>
		);
	}

	const busy = deploy.isPending;
	return (
		<DialogContent
			size="lg"
			title={`Deploy ${template.name}`}
			description={`Creates ${template.services.length} ${template.services.length === 1 ? "service" : "services"} in the environment you pick and starts them.`}
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-5"
				aria-label="Deploy template"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<TargetFields
					value={{
						projectId: values.projectId,
						environmentId: values.environmentId,
						nodeId: values.nodeId,
					}}
					onChange={set}
					errors={errors}
					disabled={busy}
				/>
				{template.domainSlots.length > 0 ? (
					<fieldset className="flex flex-col gap-3 border-t pt-4" disabled={busy}>
						<legend className="sr-only">Domains</legend>
						<div className="flex items-start justify-between gap-6">
							<div>
								<label htmlFor="custom-hosts" className="text-[13px] font-medium text-fg">
									Choose hostnames myself
								</label>
								<p className="mt-0.5 text-xs text-muted">
									Otherwise each public service gets a generated hostname under the base domain.
								</p>
							</div>
							<Switch
								id="custom-hosts"
								checked={values.customHosts}
								onCheckedChange={(customHosts) => set({ customHosts })}
							/>
						</div>
						{values.customHosts ? (
							<div className="grid gap-3 sm:grid-cols-2">
								{template.domainSlots.map((slot) => (
									<Field
										key={slot.key}
										label={
											<span>
												{slot.service} <span className="num text-faint">:{slot.port}</span>
											</span>
										}
										error={errors[`host:${slot.key}`] ?? errors[`domains.${slot.key}`] ?? null}
									>
										<Input
											mono
											autoComplete="off"
											autoCapitalize="none"
											spellCheck={false}
											placeholder="stats.example.com"
											value={values.hosts[slot.key] ?? ""}
											onChange={(e) =>
												set({ hosts: { ...values.hosts, [slot.key]: e.target.value } })
											}
										/>
									</Field>
								))}
							</div>
						) : (
							<Field
								label="Base domain"
								error={errors.baseDomain ?? null}
								helper={
									orgBase
										? `Empty uses the organization base domain, ${orgBase}.`
										: "Empty uses the organization base domain, or localhost when none is set."
								}
							>
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									placeholder={orgBase ?? "localhost"}
									value={values.baseDomain}
									onChange={(e) => set({ baseDomain: e.target.value })}
								/>
							</Field>
						)}
					</fieldset>
				) : null}
				<Field
					label="Name prefix"
					error={errors.namePrefix ?? null}
					helper="Optional. Prepended to service names so the same template can be deployed twice in one environment."
				>
					<Input
						mono
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						placeholder="staging"
						value={values.namePrefix}
						disabled={busy}
						onChange={(e) => set({ namePrefix: e.target.value })}
					/>
				</Field>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Creating services">
						Deploy
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
