import { Lightning } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	CHECK_TYPE_LABEL,
	type CheckDto,
	type CheckFormValues,
	canTest,
	emptyCheckForm,
	formFromCheck,
	mapCheckErrors,
	type TestOutcome,
	testOutcome,
	toCheckInput,
	toTestInput,
	validateCheckForm,
} from "./uptime-model";

export interface CheckDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Present when editing. */
	check?: CheckDto;
	/** Pre-binds a new check to a service (the service's Uptime tab). */
	serviceId?: string;
}

const TYPE_OPTIONS = (["http", "tcp", "tls-expiry"] as const).map((value) => ({
	value,
	label: CHECK_TYPE_LABEL[value],
}));

export function CheckDialog(props: CheckDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, check, serviceId }: CheckDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const nodes = useNodeOptions();
	const editing = check !== undefined;
	const [values, setValues] = useState<CheckFormValues>(() =>
		check ? formFromCheck(check) : emptyCheckForm(serviceId),
	);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const [outcome, setOutcome] = useState<TestOutcome | null>(null);
	const set = <K extends keyof CheckFormValues>(key: K, value: CheckFormValues[K]) => {
		setValues((v) => ({ ...v, [key]: value }));
		setOutcome(null);
	};

	const done = (title: string, name: string) => {
		void queryClient.invalidateQueries(trpc.uptime.pathFilter());
		toast.success(title, { description: name });
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(mapCheckErrors(apiFieldErrors(apiError(e))));
	const create = useMutation(
		trpc.uptime.check.create.mutationOptions({
			onSuccess: (row) => done("Check created", row.name),
			onError,
		}),
	);
	const update = useMutation(
		trpc.uptime.check.update.mutationOptions({
			onSuccess: (row) => done("Check updated", row.name),
			onError,
		}),
	);
	const test = useMutation(
		trpc.uptime.check.test.mutationOptions({
			onSuccess: (answer) => setOutcome(testOutcome(answer)),
			onError: (e) => setOutcome({ kind: "unavailable", reason: apiError(e).message }),
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateCheckForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		const input = toCheckInput(values);
		if (check) update.mutate({ id: check.id, ...input });
		else create.mutate(input);
	}

	const http = values.type === "http";
	const nodeOptions = nodes.options.map((n) => ({
		value: n.id,
		label: n.name,
		hint: n.status === "online" ? undefined : n.status,
	}));

	return (
		<DialogContent
			size="xl"
			title={editing ? `Edit ${check.name}` : "New uptime check"}
			description="Probes a target on a timer. A failure must repeat before the check is called down, so one dropped packet does not page anyone."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5" aria-label="Uptime check">
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}

				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Name" required error={errors.name ?? null}>
						<Input
							autoFocus
							autoComplete="off"
							placeholder="Storefront home page"
							value={values.name}
							disabled={busy}
							onChange={(e) => set("name", e.target.value)}
						/>
					</Field>
					<Field label="Type" required>
						<Select
							options={TYPE_OPTIONS}
							value={values.type}
							disabled={busy || editing}
							onValueChange={(next) =>
								set("type", TYPE_OPTIONS.find((o) => o.value === next)?.value ?? "http")
							}
						/>
					</Field>
				</div>

				{http ? (
					<>
						<div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
							<Field label="Address" required error={errors.url ?? null}>
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									placeholder="https://shop.example.com/health"
									value={values.url}
									disabled={busy}
									onChange={(e) => set("url", e.target.value)}
								/>
							</Field>
							<Field label="Method">
								<Select
									options={[
										{ value: "GET", label: "GET" },
										{ value: "HEAD", label: "HEAD" },
									]}
									value={values.method}
									disabled={busy}
									onValueChange={(next) => set("method", next === "HEAD" ? "HEAD" : "GET")}
								/>
							</Field>
						</div>
						<div className="grid gap-4 sm:grid-cols-2">
							<Field
								label="Expected status"
								error={errors.expectStatus ?? null}
								helper="Codes and ranges that count as healthy."
							>
								<Input
									mono
									autoComplete="off"
									value={values.expectStatus}
									disabled={busy}
									onChange={(e) => set("expectStatus", e.target.value)}
								/>
							</Field>
							<Field
								label="Keyword"
								error={errors.keyword ?? null}
								helper="Optional text to look for in the response body."
							>
								<Input
									autoComplete="off"
									value={values.keyword}
									disabled={busy}
									onChange={(e) => set("keyword", e.target.value)}
								/>
							</Field>
						</div>
						{values.keyword.trim() !== "" ? (
							<RadioGroup
								aria-label="Keyword rule"
								orientation="horizontal"
								className="flex flex-wrap items-center gap-5"
								value={values.keywordMode}
								disabled={busy}
								onValueChange={(next) =>
									set("keywordMode", next === "absent" ? "absent" : "present")
								}
							>
								<RadioItem value="present" label="Must appear in the response" />
								<RadioItem value="absent" label="Must not appear in the response" />
							</RadioGroup>
						) : null}
						<div className="grid gap-3 sm:grid-cols-2">
							<ToggleRow
								id="check-redirects"
								label="Follow redirects"
								help="Only https redirects to the same host, up to three."
								checked={values.followRedirects}
								disabled={busy}
								onChange={(v) => set("followRedirects", v)}
							/>
							<ToggleRow
								id="check-verify-tls"
								label="Verify the certificate"
								help="Turn off only for a self-signed target you trust."
								checked={values.verifyTls}
								disabled={busy}
								onChange={(v) => set("verifyTls", v)}
							/>
						</div>
					</>
				) : (
					<div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
						<Field label="Host" required error={errors.host ?? null}>
							<Input
								mono
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="db.example.com"
								value={values.host}
								disabled={busy}
								onChange={(e) => set("host", e.target.value)}
							/>
						</Field>
						<Field
							label="Port"
							required={values.type === "tcp"}
							error={errors.port ?? null}
							helper={values.type === "tls-expiry" ? "Default 443." : undefined}
						>
							<Input
								mono
								inputMode="numeric"
								autoComplete="off"
								value={values.port}
								disabled={busy}
								onChange={(e) => set("port", e.target.value)}
							/>
						</Field>
					</div>
				)}

				<div className="flex flex-col gap-3 border-t pt-4">
					<span id="check-vantage" className="text-[13px] font-medium text-fg">
						Where the check runs from
					</span>
					<RadioGroup
						aria-labelledby="check-vantage"
						orientation="horizontal"
						className="flex flex-wrap items-start gap-x-6 gap-y-2"
						value={values.vantage}
						disabled={busy}
						onValueChange={(next) => set("vantage", next === "node" ? "node" : "control-plane")}
					>
						<RadioItem
							value="control-plane"
							label="Control plane"
							description="Probes from the internet side. Public addresses only."
						/>
						<RadioItem
							value="node"
							label="A server"
							description="Probes from inside your network. Can reach private addresses."
						/>
					</RadioGroup>
					{values.vantage === "node" ? (
						<Field label="Server" required error={errors.nodeId ?? null} className="sm:max-w-sm">
							{nodes.available ? (
								<Select
									options={nodeOptions}
									value={values.nodeId}
									placeholder="Choose a server"
									disabled={busy}
									onValueChange={(next) => set("nodeId", next)}
								/>
							) : (
								<Input
									mono
									autoComplete="off"
									placeholder="Server id"
									value={values.nodeId}
									disabled={busy}
									onChange={(e) => set("nodeId", e.target.value)}
								/>
							)}
						</Field>
					) : null}
				</div>

				<div className="grid gap-4 border-t pt-4 sm:grid-cols-4">
					<NumberField
						label="Interval"
						unit="s"
						value={values.intervalSec}
						error={errors.intervalSec}
						disabled={busy}
						onChange={(v) => set("intervalSec", v)}
					/>
					<NumberField
						label="Timeout"
						unit="s"
						value={values.timeoutSec}
						error={errors.timeoutSec}
						disabled={busy}
						onChange={(v) => set("timeoutSec", v)}
					/>
					<NumberField
						label="Retries"
						value={values.retries}
						error={errors.retries}
						disabled={busy}
						helper="Failures in a row before down."
						onChange={(v) => set("retries", v)}
					/>
					<NumberField
						label="Slow after"
						unit="ms"
						value={values.latencyThresholdMs}
						error={errors.latencyThresholdMs}
						disabled={busy}
						helper="Optional. Three slow answers in a row make it degraded."
						onChange={(v) => set("latencyThresholdMs", v)}
					/>
				</div>

				{values.type === "tls-expiry" ? (
					<div className="grid gap-4 sm:grid-cols-2">
						<NumberField
							label="Warn when fewer than"
							unit="days"
							value={values.tlsWarnDays}
							error={errors.tlsWarnDays}
							disabled={busy}
							onChange={(v) => set("tlsWarnDays", v)}
						/>
						<NumberField
							label="Critical when fewer than"
							unit="days"
							value={values.tlsCriticalDays}
							error={errors.tlsCriticalDays}
							disabled={busy}
							onChange={(v) => set("tlsCriticalDays", v)}
						/>
					</div>
				) : null}

				<ToggleRow
					id="check-enabled"
					label="Enabled"
					help="A paused check keeps its history but is not probed."
					checked={values.enabled}
					disabled={busy}
					onChange={(v) => set("enabled", v)}
				/>

				{outcome ? (
					<FormAlert tone={outcome.kind === "ok" ? "success" : "warn"}>
						{outcome.kind === "unavailable"
							? `Could not run the test: ${outcome.reason}`
							: outcome.kind === "ok"
								? `Reachable: ${outcome.text}`
								: `Failed: ${outcome.text}`}
					</FormAlert>
				) : null}

				<DialogFooter>
					<Button
						variant="outline"
						className="mr-auto"
						disabled={busy || !canTest(values)}
						loading={test.isPending}
						loadingLabel="Testing"
						leadingIcon={<Lightning weight="fill" className="size-3.5" />}
						onClick={() => test.mutate(toTestInput(values))}
					>
						Test now
					</Button>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Create check"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}

function NumberField({
	label,
	unit,
	value,
	error,
	helper,
	disabled,
	onChange,
}: {
	label: string;
	unit?: string;
	value: string;
	error: string | undefined;
	helper?: string;
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<Field label={label} error={error ?? null} helper={helper}>
			<Input
				mono
				inputMode="numeric"
				autoComplete="off"
				value={value}
				disabled={disabled}
				{...(unit ? { trailing: <span className="text-xs text-faint">{unit}</span> } : {})}
				onChange={(e) => onChange(e.target.value)}
			/>
		</Field>
	);
}

function ToggleRow({
	id,
	label,
	help,
	checked,
	disabled,
	onChange,
}: {
	id: string;
	label: string;
	help: string;
	checked: boolean;
	disabled: boolean;
	onChange: (value: boolean) => void;
}) {
	return (
		<div className="flex items-start justify-between gap-4">
			<div>
				<label htmlFor={id} className="text-[13px] font-medium text-fg">
					{label}
				</label>
				<p className="mt-0.5 text-xs text-muted">{help}</p>
			</div>
			<Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
		</div>
	);
}
