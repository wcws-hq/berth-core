import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { CheckRow } from "./CheckRow";
import {
	buildRuleInput,
	buildRulePatch,
	type ChannelDto,
	EVENT_GROUPS,
	EVENT_INFO,
	emptyRuleForm,
	groupState,
	needsThresholds,
	type RuleDto,
	type RuleFormErrors,
	type RuleFormValues,
	ruleToForm,
	type ScopeMode,
	toggleEvents,
	validateRuleForm,
} from "./notification-model";
import { ScopePicker } from "./ScopePicker";
import { useScopeOptions } from "./use-notification-data";

export interface RuleDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	channel: ChannelDto;
	/** Present when editing. */
	rule?: RuleDto;
}

export function RuleDialog(props: RuleDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

/** Server error paths that have a place in this form; everything else becomes a form-wide alert. */
function ruleServerErrors(errors: Record<string, string>): RuleFormErrors {
	const out: RuleFormErrors = {};
	for (const [path, message] of Object.entries(errors)) {
		const head = path.split(".")[0] ?? "";
		const key =
			head === "name" || head === "events"
				? head
				: head === "scope"
					? "scope"
					: head === "thresholds"
						? "thresholds"
						: "";
		out[key] ??= message;
	}
	return out;
}

function PercentField({
	label,
	value,
	error,
	disabled,
	onChange,
}: {
	label: string;
	value: string;
	error: string | undefined;
	disabled: boolean;
	onChange: (next: string) => void;
}) {
	return (
		<Field label={label} error={error ?? null}>
			<Input
				inputMode="numeric"
				className="num"
				trailing="%"
				placeholder="Off"
				value={value}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value)}
			/>
		</Field>
	);
}

function Body({ onOpenChange, channel, rule }: RuleDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = rule !== undefined;
	const [values, setValues] = useState<RuleFormValues>(() =>
		rule ? ruleToForm(rule) : emptyRuleForm(),
	);
	const [errors, setErrors] = useState<RuleFormErrors>({});
	const scope = useScopeOptions();

	const set = <K extends keyof RuleFormValues>(key: K, value: RuleFormValues[K]) => {
		setValues((v) => ({ ...v, [key]: value }));
		setErrors({});
	};

	const done = () => {
		void queryClient.invalidateQueries(trpc.notification.pathFilter());
		onOpenChange(false);
	};
	const create = useMutation(
		trpc.notification.rule.create.mutationOptions({
			onSuccess: (row) => {
				toast.success("Rule added", { description: row.name });
				done();
			},
			onError: (e) => setErrors(ruleServerErrors(apiFieldErrors(apiError(e), "name"))),
		}),
	);
	const update = useMutation(
		trpc.notification.rule.update.mutationOptions({
			onSuccess: (row) => {
				toast.success("Rule updated", { description: row.name });
				done();
			},
			onError: (e) => setErrors(ruleServerErrors(apiFieldErrors(apiError(e), "name"))),
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateRuleForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (rule) {
			const patch = buildRulePatch(rule, values);
			if (Object.keys(patch).length === 0) {
				onOpenChange(false);
				return;
			}
			update.mutate({ id: rule.id, ...patch });
		} else {
			create.mutate({ channelId: channel.id, ...buildRuleInput(values) });
		}
	}

	return (
		<DialogContent
			size="xl"
			title={editing ? `Edit ${rule.name}` : "Add a rule"}
			description={`Decides which events go to ${channel.name}.`}
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-5"
				aria-label="Notification rule"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="Production failures"
						value={values.name}
						disabled={busy}
						onChange={(e) => set("name", e.target.value)}
					/>
				</Field>

				<fieldset className="flex flex-col gap-3">
					<legend className="text-[13px] font-medium text-fg">
						Events<span className="ml-0.5 text-faint">*</span>
					</legend>
					<div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
						{EVENT_GROUPS.map((group) => {
							const state = groupState(values.events, group);
							return (
								<fieldset key={group.id} className="flex min-w-0 flex-col gap-2">
									<legend className="sr-only">{group.label}</legend>
									<CheckRow
										checked={state}
										disabled={busy}
										labelClassName="text-[11px] font-medium tracking-wide text-faint uppercase"
										onCheckedChange={(on) =>
											set("events", toggleEvents(values.events, group.events, on))
										}
									>
										{group.label}
									</CheckRow>
									{group.events.map((event) => (
										<CheckRow
											key={event}
											className="pl-1.5"
											labelClassName="text-[13px] leading-5 text-fg"
											checked={values.events.includes(event)}
											disabled={busy}
											onCheckedChange={(on) =>
												set("events", toggleEvents(values.events, [event], on))
											}
										>
											{EVENT_INFO[event].label}
											<span className="block text-xs text-muted">
												{EVENT_INFO[event].description}
											</span>
										</CheckRow>
									))}
								</fieldset>
							);
						})}
					</div>
					{errors.events ? (
						<p role="alert" className="text-xs text-danger">
							{errors.events}
						</p>
					) : null}
				</fieldset>

				{needsThresholds(values.events) ? (
					<fieldset className="flex flex-col gap-3 rounded-lg border border-line-strong px-4 py-3">
						<legend className="px-1.5 text-[13px] font-medium text-fg">Resource limits</legend>
						<p className="text-xs text-muted">
							A node alert fires when any limit you set stays crossed for the whole time. Leave a
							limit empty to ignore that resource.
						</p>
						<div className="grid gap-3 sm:grid-cols-4">
							<PercentField
								label="CPU"
								value={values.cpu}
								error={errors.cpu}
								disabled={busy}
								onChange={(v) => set("cpu", v)}
							/>
							<PercentField
								label="Memory"
								value={values.memory}
								error={errors.memory}
								disabled={busy}
								onChange={(v) => set("memory", v)}
							/>
							<PercentField
								label="Disk"
								value={values.disk}
								error={errors.disk}
								disabled={busy}
								onChange={(v) => set("disk", v)}
							/>
							<Field label="For" error={errors.minutes ?? null}>
								<Input
									inputMode="numeric"
									className="num"
									trailing="min"
									value={values.minutes}
									disabled={busy}
									onChange={(e) => set("minutes", e.target.value)}
								/>
							</Field>
						</div>
						{errors.thresholds ? (
							<p role="alert" className="text-xs text-danger">
								{errors.thresholds}
							</p>
						) : null}
					</fieldset>
				) : null}

				<fieldset className="flex flex-col gap-3">
					<legend className="mb-1 text-[13px] font-medium text-fg">Scope</legend>
					<RadioGroup
						value={values.scopeMode}
						onValueChange={(next) => set("scopeMode", next as ScopeMode)}
						aria-label="Scope"
					>
						<RadioItem
							value="all"
							label="All projects and services"
							description="Every deployment, backup and service event in the organization."
							disabled={busy}
						/>
						<RadioItem
							value="selected"
							label="Selected"
							description="Only the projects and services you pick. A service matches when it is in a picked project or is picked itself."
							disabled={busy}
						/>
					</RadioGroup>
					{values.scopeMode === "selected" ? (
						<div className="grid gap-4 sm:grid-cols-2">
							<ScopePicker
								label="Projects"
								noun="project"
								options={scope.projects}
								selected={values.projectIds}
								loading={scope.loading}
								disabled={busy}
								unavailable={
									scope.canProjects
										? undefined
										: "You need the project:read permission to pick projects."
								}
								onChange={(ids) => set("projectIds", ids)}
							/>
							<ScopePicker
								label="Services"
								noun="service"
								options={scope.services}
								selected={values.serviceIds}
								loading={scope.loading}
								disabled={busy}
								unavailable={
									scope.canServices
										? undefined
										: "You need the service:read permission to pick services."
								}
								onChange={(ids) => set("serviceIds", ids)}
							/>
						</div>
					) : null}
					{errors.scope ? (
						<p role="alert" className="text-xs text-danger">
							{errors.scope}
						</p>
					) : null}
					<p className="text-xs text-muted">
						Node events are not tied to a project, so the scope does not apply to them.
					</p>
				</fieldset>

				<div className="flex items-start justify-between gap-6">
					<div>
						<label htmlFor="rule-enabled" className="text-[13px] font-medium text-fg">
							Enabled
						</label>
						<p className="mt-0.5 text-xs text-muted">A disabled rule sends nothing.</p>
					</div>
					<Switch
						id="rule-enabled"
						checked={values.enabled}
						disabled={busy}
						onCheckedChange={(checked) => set("enabled", checked)}
					/>
				</div>

				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Add rule"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
