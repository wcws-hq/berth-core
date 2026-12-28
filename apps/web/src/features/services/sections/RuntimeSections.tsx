import { HardDrives } from "@phosphor-icons/react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { Checkbox } from "@/ui/checkbox";
import { Combobox } from "@/ui/combobox";
import { Input, Textarea } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { EmptyHint, PathIssues, SpecField, ToggleRow, useEditor } from "../form-kit";
import { NODE_STATUS_TONE } from "../nodes";
import type { Capability, HealthKind, SloForm, SpecForm, StrategyType } from "../spec-form";
import type { SectionProps } from "./types";

export function PlacementSection({ form, onChange }: SectionProps) {
	const { nodes, readOnly } = useEditor();
	const known = nodes.options.some((n) => n.id === form.nodeId);
	const options = [
		...nodes.options.map((n) => ({
			value: n.id,
			label: n.name,
			hint: `${n.runtime} / ${n.status}`,
			keywords: [n.hostname ?? "", n.runtime],
		})),
		// a service keeps its node even when the list no longer shows it (revoked, or no node:read)
		...(form.nodeId && !known
			? [{ value: form.nodeId, label: form.nodeId, hint: "unlisted" }]
			: []),
	];
	const selected = nodes.options.find((n) => n.id === form.nodeId);

	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="placement" />
			<div className="grid gap-5 sm:grid-cols-2">
				<SpecField
					path="nodeId"
					label="Server or cluster"
					required
					className="sm:col-span-2"
					helper={
						selected ? (
							<span className="inline-flex items-center gap-2">
								<StatusDot tone={NODE_STATUS_TONE[selected.status]} />
								{selected.runtime === "kubernetes" ? "Kubernetes cluster" : "Docker host"},{" "}
								{selected.status}
							</span>
						) : undefined
					}
				>
					{nodes.loading ? (
						<Skeleton className="h-8 w-full" />
					) : nodes.available ? (
						<Combobox
							options={options}
							value={form.nodeId}
							disabled={readOnly}
							placeholder="Choose where to run this service"
							searchPlaceholder="Search servers and clusters"
							emptyLabel="No servers or clusters"
							onValueChange={(v) => onChange({ ...form, nodeId: v })}
						/>
					) : (
						<Input
							mono
							value={form.nodeId}
							disabled={readOnly}
							placeholder="nod_..."
							autoComplete="off"
							onChange={(e) => onChange({ ...form, nodeId: e.target.value })}
						/>
					)}
				</SpecField>
				{nodes.available && !nodes.loading && nodes.options.length === 0 ? (
					<div className="sm:col-span-2">
						<EmptyHint>
							<HardDrives aria-hidden className="mr-2 inline size-4 text-accent" />
							No server or cluster is enrolled yet.{" "}
							<Link to="/nodes" className="text-accent underline-offset-4 hover:underline">
								Enroll one
							</Link>{" "}
							with a join token, then pick it here.
						</EmptyHint>
					</div>
				) : null}
				{nodes.available ? null : (
					<p className="text-xs text-muted sm:col-span-2">
						The node list needs the node:read permission. Paste the node id instead.
					</p>
				)}
				<SpecField
					path="replicas"
					label="Replicas"
					helper="0 keeps the definition but runs nothing."
				>
					<Input
						mono
						inputMode="numeric"
						value={form.replicas}
						disabled={readOnly}
						onChange={(e) => onChange({ ...form, replicas: e.target.value })}
					/>
				</SpecField>
				<SpecField path="exposure" label="Exposure">
					<RadioGroup
						aria-label="Exposure"
						value={form.exposure}
						disabled={readOnly}
						onValueChange={(v) => onChange({ ...form, exposure: v as SpecForm["exposure"] })}
					>
						<RadioItem
							value="public"
							label="Public"
							description="Routed through the edge proxy when it has domains."
						/>
						<RadioItem
							value="internal"
							label="Internal"
							description="No router. Reachable only from services in the same environment."
						/>
					</RadioGroup>
				</SpecField>
			</div>
		</div>
	);
}

const PRESETS = [
	{ label: "Small", cpu: "250", mem: "256" },
	{ label: "Medium", cpu: "500", mem: "512" },
	{ label: "Large", cpu: "1000", mem: "1024" },
	{ label: "XL", cpu: "2000", mem: "4096" },
] as const;

export function ResourcesSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const cpu = Number(form.cpuMillis);
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="resources" />
			<div className="flex flex-wrap gap-2">
				{PRESETS.map((p) => {
					const active = form.cpuMillis === p.cpu && form.memoryMiB === p.mem;
					return (
						<button
							key={p.label}
							type="button"
							disabled={readOnly}
							aria-pressed={active}
							onClick={() => onChange({ ...form, cpuMillis: p.cpu, memoryMiB: p.mem })}
							className={cn(
								"rounded-md border px-3 py-1.5 text-left text-xs transition-colors focus-ring disabled:opacity-50",
								active
									? "border-accent-line bg-accent-soft text-fg"
									: "border-line-strong text-muted hover:border-white/25 hover:text-fg",
							)}
						>
							<span className="block font-medium">{p.label}</span>
							<span className="num text-[11px] text-faint">
								{Number(p.cpu) / 1000} vCPU, {p.mem} MiB
							</span>
						</button>
					);
				})}
			</div>
			<div className="grid gap-5 sm:grid-cols-2">
				<SpecField
					path="resources.cpuMillis"
					label="CPU (millicores)"
					helper={Number.isFinite(cpu) && cpu > 0 ? `${cpu / 1000} vCPU` : undefined}
				>
					<Input
						mono
						inputMode="numeric"
						value={form.cpuMillis}
						disabled={readOnly}
						onChange={(e) => onChange({ ...form, cpuMillis: e.target.value })}
					/>
				</SpecField>
				<SpecField path="resources.memoryMiB" label="Memory (MiB)">
					<Input
						mono
						inputMode="numeric"
						value={form.memoryMiB}
						disabled={readOnly}
						onChange={(e) => onChange({ ...form, memoryMiB: e.target.value })}
					/>
				</SpecField>
			</div>
		</div>
	);
}

const HEALTH_KINDS = [
	{ value: "none", label: "None (running for 5 seconds counts as healthy)" },
	{ value: "http", label: "HTTP request" },
	{ value: "tcp", label: "TCP connection" },
	{ value: "cmd", label: "Command inside the container" },
] as const;

export function HealthSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const h = form.health;
	const set = (patch: Partial<SpecForm["health"]>) =>
		onChange({ ...form, health: { ...h, ...patch } });
	const timing = [
		{ key: "intervalSec", label: "Interval (s)" },
		{ key: "timeoutSec", label: "Timeout (s)" },
		{ key: "retries", label: "Retries" },
		{ key: "startPeriodSec", label: "Start period (s)" },
	] as const;
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="health" title="Health check" />
			<SpecField path="health.type" label="Check type">
				<Select
					options={HEALTH_KINDS}
					value={h.kind}
					disabled={readOnly}
					onValueChange={(v) => set({ kind: v as HealthKind })}
				/>
			</SpecField>
			{h.kind === "none" ? null : (
				<div className="grid gap-5 sm:grid-cols-2">
					{h.kind === "http" ? (
						<SpecField path="health.path" label="Path">
							<Input
								mono
								value={h.path}
								disabled={readOnly}
								onChange={(e) => set({ path: e.target.value })}
							/>
						</SpecField>
					) : null}
					{h.kind === "cmd" ? (
						<SpecField
							path="health.command"
							label="Command"
							helper="One argument per line. Exit code 0 means healthy."
							className="sm:col-span-2"
						>
							<Textarea
								mono
								rows={3}
								value={h.command}
								disabled={readOnly}
								placeholder={"pg_isready\n-U\napp"}
								spellCheck={false}
								onChange={(e) => set({ command: e.target.value })}
							/>
						</SpecField>
					) : (
						<SpecField path="health.port" label="Port">
							<Input
								mono
								inputMode="numeric"
								value={h.port}
								disabled={readOnly}
								onChange={(e) => set({ port: e.target.value })}
							/>
						</SpecField>
					)}
					{timing.map((t) => (
						<SpecField key={t.key} path={`health.${t.key}`} label={t.label}>
							<Input
								mono
								inputMode="numeric"
								value={h[t.key]}
								disabled={readOnly}
								onChange={(e) => set({ [t.key]: e.target.value })}
							/>
						</SpecField>
					))}
				</div>
			)}
		</div>
	);
}

const STRATEGIES: { value: StrategyType; label: string; description: string }[] = [
	{
		value: "rolling",
		label: "Rolling",
		description: "Start the new replicas, wait until they are healthy, then stop the old ones.",
	},
	{
		value: "recreate",
		label: "Recreate",
		description: "Stop the old replicas first. Simple, but there is downtime during the switch.",
	},
	{
		value: "bluegreen",
		label: "Blue-green",
		description: "Bring up a full new set, switch routing once healthy, then drain the old set.",
	},
	{
		value: "canary",
		label: "Canary",
		description: "Send a share of traffic to the new version and promote it after the health gate.",
	},
];

export function StrategySection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const s = form.strategy;
	const set = (patch: Partial<SpecForm["strategy"]>) =>
		onChange({ ...form, strategy: { ...s, ...patch } });
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="strategy" title="Deploy strategy" />
			<RadioGroup
				aria-label="Deploy strategy"
				value={s.type}
				disabled={readOnly}
				onValueChange={(v) => set({ type: v as StrategyType })}
				className="gap-3 sm:grid-cols-2"
			>
				{STRATEGIES.map((o) => (
					<RadioItem key={o.value} value={o.value} label={o.label} description={o.description} />
				))}
			</RadioGroup>
			{s.type === "recreate" ? null : (
				<div className="grid gap-5 sm:grid-cols-2">
					{s.type === "canary" ? (
						<SpecField
							path="strategy.canaryPercent"
							label="Canary traffic (%)"
							helper="Share of requests sent to the new version."
						>
							<Input
								mono
								inputMode="numeric"
								value={s.canaryPercent}
								disabled={readOnly}
								onChange={(e) => set({ canaryPercent: e.target.value })}
							/>
						</SpecField>
					) : null}
					<SpecField
						path="strategy.healthGateSec"
						label="Health gate (s)"
						helper="How long the new version must stay healthy before it is promoted."
					>
						<Input
							mono
							inputMode="numeric"
							value={s.healthGateSec}
							disabled={readOnly}
							onChange={(e) => set({ healthGateSec: e.target.value })}
						/>
					</SpecField>
				</div>
			)}
			{s.type === "canary" ? <TrafficPolicyFields form={form} onChange={onChange} /> : null}
			<ToggleRow
				label="Roll back automatically"
				description="When a new revision fails its health gate, keep or restore the previous one."
				checked={s.autoRollback}
				disabled={readOnly}
				onCheckedChange={(v) => set({ autoRollback: v })}
			/>
		</div>
	);
}

const INSUFFICIENT_POLICIES: {
	value: SloForm["onInsufficientTraffic"];
	label: string;
	description: string;
}[] = [
	{
		value: "extend",
		label: "Extend, then roll back",
		description: "Observe the step longer (up to three times). Still too quiet: roll back.",
	},
	{
		value: "promote",
		label: "Promote",
		description:
			"A canary that cannot be judged is promoted, unless its few requests already fail.",
	},
	{
		value: "rollback",
		label: "Roll back",
		description: "No traffic, no proof: go back to the stable revision.",
	},
];

/** Progressive delivery: the canary is promoted or rolled back from the live error rate and latency of its requests. */
function TrafficPolicyFields({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const slo = form.strategy.slo;
	const set = (patch: Partial<SloForm>) =>
		onChange({ ...form, strategy: { ...form.strategy, slo: { ...slo, ...patch } } });
	const field = (key: keyof SloForm & string, label: string, helper: string, placeholder = "") => (
		<SpecField path={`strategy.slo.${key}`} label={label} helper={helper}>
			<Input
				mono
				inputMode="decimal"
				placeholder={placeholder}
				value={String(slo[key])}
				disabled={readOnly}
				onChange={(e) => set({ [key]: e.target.value })}
			/>
		</SpecField>
	);
	return (
		<div className="flex flex-col gap-5" data-testid="traffic-policy">
			<ToggleRow
				label="Judge the canary by live traffic"
				description="Shift traffic in steps and promote or roll back automatically from the error rate and latency the proxy measures."
				checked={slo.enabled}
				disabled={readOnly}
				onCheckedChange={(v) => set({ enabled: v })}
			/>
			{slo.enabled ? (
				<>
					<div className="grid gap-5 sm:grid-cols-2">
						<SpecField
							path="strategy.slo.steps"
							label="Traffic steps (%)"
							helper="Share of requests the canary gets at each step, rising, for example 5, 25, 50."
						>
							<Input
								mono
								value={slo.steps}
								disabled={readOnly}
								onChange={(e) => set({ steps: e.target.value })}
							/>
						</SpecField>
						{field("observeSec", "Observe each step (s)", "At least 30 seconds.")}
						{field(
							"minRequests",
							"Requests per step",
							"Canary requests needed before a step can be judged.",
						)}
						{field(
							"maxErrorRatePct",
							"Max error rate (%)",
							"Share of 5xx responses of the canary. 4xx never counts.",
						)}
						{field(
							"maxP95Ms",
							"Max p95 latency (ms)",
							"Optional ceiling for the canary's 95th percentile.",
							"off",
						)}
						{field(
							"maxP95RegressionPct",
							"Max p95 regression (%)",
							"Optional: how much slower than the stable revision, same window.",
							"off",
						)}
					</div>
					<RadioGroup
						aria-label="When a step has too little traffic"
						value={slo.onInsufficientTraffic}
						disabled={readOnly}
						onValueChange={(v) =>
							set({ onInsufficientTraffic: v as SloForm["onInsufficientTraffic"] })
						}
						className="gap-3 sm:grid-cols-3"
					>
						{INSUFFICIENT_POLICIES.map((o) => (
							<RadioItem
								key={o.value}
								value={o.value}
								label={o.label}
								description={o.description}
							/>
						))}
					</RadioGroup>
					<ToggleRow
						label="Require a healthy canary"
						description="Roll back when the canary's replicas stop being healthy while it is observed."
						checked={slo.requireHealthy}
						disabled={readOnly}
						onCheckedChange={(v) => set({ requireHealthy: v })}
					/>
				</>
			) : null}
		</div>
	);
}

const CAPABILITIES: { value: Capability; note: string }[] = [
	{ value: "NET_BIND_SERVICE", note: "Bind ports below 1024" },
	{ value: "CHOWN", note: "Change file ownership" },
	{ value: "SETUID", note: "Change user ids" },
	{ value: "SETGID", note: "Change group ids" },
	{ value: "DAC_OVERRIDE", note: "Bypass file permission checks" },
	{ value: "FOWNER", note: "Bypass owner checks on files" },
];

export function SecuritySection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const s = form.security;
	const set = (patch: Partial<SpecForm["security"]>) =>
		onChange({ ...form, security: { ...s, ...patch } });
	const toggleCap = (cap: Capability, on: boolean) =>
		set({
			capabilitiesAdd: on
				? [...s.capabilitiesAdd.filter((c) => c !== cap), cap]
				: s.capabilitiesAdd.filter((c) => c !== cap),
		});
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="security" title="Security profile" />
			<div className="grid gap-5 sm:grid-cols-2">
				<SpecField
					path="security.profile"
					label="Pod security profile"
					helper="Restricted is the default. Baseline needs to be allowed by the organization policy and the environment."
					className="sm:col-span-2"
				>
					<Select
						options={[
							{ value: "restricted", label: "Restricted" },
							{ value: "baseline", label: "Baseline" },
						]}
						value={s.profile}
						disabled={readOnly}
						onValueChange={(v) => set({ profile: v as SpecForm["security"]["profile"] })}
					/>
				</SpecField>
				<SpecField path="security.runAsUser" label="Run as user (uid)">
					<Input
						mono
						inputMode="numeric"
						value={s.runAsUser}
						disabled={readOnly}
						onChange={(e) => set({ runAsUser: e.target.value })}
					/>
				</SpecField>
				<SpecField path="security.runAsGroup" label="Run as group (gid)">
					<Input
						mono
						inputMode="numeric"
						value={s.runAsGroup}
						disabled={readOnly}
						onChange={(e) => set({ runAsGroup: e.target.value })}
					/>
				</SpecField>
			</div>
			<ToggleRow
				label="Read-only root filesystem"
				description="Only mounted volumes are writable. Breaks images that write to their own filesystem."
				checked={s.readOnlyRootFilesystem}
				disabled={readOnly}
				onCheckedChange={(v) => set({ readOnlyRootFilesystem: v })}
			/>
			<fieldset className="flex flex-col gap-3">
				<legend className="text-[13px] font-medium text-fg">Added capabilities</legend>
				<p className="-mt-1 text-xs text-muted">
					Privilege escalation is always off. The restricted profile only permits NET_BIND_SERVICE.
				</p>
				<div className="grid gap-2.5 sm:grid-cols-2">
					{CAPABILITIES.map((c) => {
						const id = `cap-${c.value}`;
						return (
							<div key={c.value} className="flex items-start gap-2.5">
								<Checkbox
									id={id}
									checked={s.capabilitiesAdd.includes(c.value)}
									disabled={readOnly}
									onCheckedChange={(v) => toggleCap(c.value, v === true)}
									className="mt-0.5"
								/>
								<label htmlFor={id} className="text-[13px] leading-5 text-fg">
									<span className="num">{c.value}</span>
									<span className="block text-xs text-muted">{c.note}</span>
								</label>
							</div>
						);
					})}
				</div>
				<PathIssues path="security.capabilitiesAdd" />
			</fieldset>
		</div>
	);
}
