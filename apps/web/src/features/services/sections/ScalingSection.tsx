import { Input } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { SectionHeader } from "@/ui/section-header";
import { PathIssues, SpecField, ToggleRow, useEditor } from "../form-kit";
import { type ScalingForm, SLEEP_COST_HINT, scalingSummary, sleepBlocker } from "../scaling-model";
import type { SectionProps } from "./types";

/** Autoscaling and scale-to-zero. Everything is off until the first switch, and off means the replica count stays as set. */
export function ScalingSection({ form, onChange }: SectionProps) {
	const { readOnly, nodes } = useEditor();
	const s = form.scaling;
	const set = (patch: Partial<ScalingForm>) => onChange({ ...form, scaling: { ...s, ...patch } });
	const node = nodes.options.find((n) => n.id === form.nodeId);
	const blocker = sleepBlocker(node);
	const number = (key: keyof ScalingForm & string, path: string, label: string, helper: string) => (
		<SpecField path={path} label={label} helper={helper}>
			<Input
				mono
				inputMode="decimal"
				value={String(s[key])}
				disabled={readOnly}
				onChange={(e) => set({ [key]: e.target.value })}
			/>
		</SpecField>
	);

	return (
		<div className="flex flex-col gap-6" data-testid="scaling-section">
			<SectionHeader id="scaling" />
			<ToggleRow
				label="Scale this service"
				description="Let the control plane change the replica count, or put the service to sleep when nobody uses it."
				checked={s.enabled}
				disabled={readOnly}
				onCheckedChange={(v) => set({ enabled: v })}
			/>
			{s.enabled ? (
				<>
					<RadioGroup
						aria-label="Scaling mode"
						value={s.mode}
						disabled={readOnly}
						onValueChange={(v) => set({ mode: v as ScalingForm["mode"] })}
						className="gap-3 sm:grid-cols-2"
					>
						<RadioItem
							value="fixed"
							label="Fixed"
							description="Always run the replica count set under Placement. Use this with sleep alone."
						/>
						<RadioItem
							value="auto"
							label="Automatic"
							description="Add replicas when the service is busy and remove them when it is quiet."
						/>
					</RadioGroup>
					{s.mode === "auto" ? (
						<div className="flex flex-col gap-5">
							<div className="grid gap-5 sm:grid-cols-2">
								{number(
									"minReplicas",
									"scaling.minReplicas",
									"Minimum replicas",
									"Never fewer than this while awake.",
								)}
								{number(
									"maxReplicas",
									"scaling.maxReplicas",
									"Maximum replicas",
									"Leave empty for your organization's limit.",
								)}
							</div>
							<div className="grid gap-5 sm:grid-cols-3">
								{number(
									"cpuPercent",
									"scaling.target.cpuPercent",
									"CPU target (%)",
									"Average CPU of a replica, as a share of its limit.",
								)}
								{number(
									"memoryPercent",
									"scaling.target.memoryPercent",
									"Memory target (%)",
									"Leave empty to ignore memory.",
								)}
								{number(
									"requestsPerReplicaPerSec",
									"scaling.target.requestsPerReplicaPerSec",
									"Requests per replica per second",
									"Leave empty to ignore traffic.",
								)}
							</div>
							<PathIssues path="scaling.target" />
							<div className="grid gap-5 sm:grid-cols-3">
								{number(
									"scaleUpCooldownSec",
									"scaling.scaleUpCooldownSec",
									"Scale up cooldown (s)",
									"Wait this long after adding replicas before adding more.",
								)}
								{number(
									"scaleDownCooldownSec",
									"scaling.scaleDownCooldownSec",
									"Scale down cooldown (s)",
									"Wait this long after any change before removing replicas.",
								)}
								{number(
									"stabilizationSec",
									"scaling.stabilizationSec",
									"Averaging window (s)",
									"Signals are averaged over this long, and every look must agree before a scale down.",
								)}
							</div>
						</div>
					) : null}
					<ToggleRow
						label="Sleep when idle"
						description="Scale to zero after a quiet spell. The next request wakes the service."
						checked={s.sleepEnabled}
						disabled={readOnly || blocker !== null}
						onCheckedChange={(v) => set({ sleepEnabled: v })}
					/>
					{blocker ? <p className="text-[13px] text-warn">{blocker}</p> : null}
					<PathIssues path="scaling.sleep" />
					{s.sleepEnabled ? (
						<div className="flex flex-col gap-5">
							<div className="grid gap-5 sm:grid-cols-2">
								{number(
									"idleMinutes",
									"scaling.sleep.idleMinutes",
									"Sleep after (minutes)",
									"At least 5. Health checks do not count as use.",
								)}
								{number(
									"wakeTimeoutSec",
									"scaling.sleep.wakeTimeoutSec",
									"Wake timeout (s)",
									"The first visitor waits this long, then sees a page that refreshes itself.",
								)}
							</div>
							{form.volumes.length > 0 ? (
								<ToggleRow
									label="This service keeps data in volumes"
									description="Stopping and starting is safe only if it shuts down cleanly and one replica writes at a time. Confirm to allow sleep."
									checked={s.confirmVolumes}
									disabled={readOnly}
									onCheckedChange={(v) => set({ confirmVolumes: v })}
								/>
							) : null}
							<p className="max-w-[62ch] text-[13px] leading-relaxed text-muted">
								{SLEEP_COST_HINT}
							</p>
						</div>
					) : null}
					<p
						className="max-w-[62ch] text-[13px] leading-relaxed text-muted"
						data-testid="scaling-summary"
					>
						{scalingSummary(s)}
					</p>
					<p className="text-[12px] text-muted">
						Scaling changes apply with the next deploy. A deploy keeps the count the autoscaler
						reached.
					</p>
				</>
			) : null}
		</div>
	);
}
