import {
	DEFAULT_RELEASE_TIMEOUT_SEC,
	MAX_EXTRA_NETWORKS,
	MAX_RELEASE_TIMEOUT_SEC,
	MAX_ULIMITS,
	type RestartPolicy,
	ULIMIT_NAMES,
} from "@wcws/shared";
import { Input, Textarea } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import {
	AddRowButton,
	EmptyHint,
	PathIssues,
	RemoveRowButton,
	SpecField,
	useEditor,
} from "../form-kit";
import { newRid, removeAt, replaceAt } from "../spec-form";
import { usePublishPolicy } from "../use-publish-policy";
import type { SectionProps } from "./types";

const RESTART_OPTIONS: readonly { value: RestartPolicy; label: string }[] = [
	{ value: "unless-stopped", label: "Unless stopped (default)" },
	{ value: "always", label: "Always" },
	{ value: "on-failure", label: "On failure" },
	{ value: "no", label: "Never" },
];

const ULIMIT_OPTIONS = ULIMIT_NAMES.map((name) => ({ value: name, label: name }));

function Block({
	title,
	description,
	children,
}: {
	title: string;
	description: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-col gap-4 border-t pt-6 first:border-t-0 first:pt-0">
			<div>
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				<p className="mt-1 max-w-[62ch] text-xs text-muted">{description}</p>
			</div>
			{children}
		</div>
	);
}

/** Start command, identity, restart policy, process limits and extra networks. Most services leave all of it alone. */
export function AdvancedSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const policy = usePublishPolicy();
	const networksAllowed = policy?.allowExtraNetworks === true;
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="advanced" />

			<Block
				title="Start command"
				description="Optional. Leave empty to use the image's own entrypoint. One argument per line, no shell quoting."
			>
				<div className="grid gap-5 sm:grid-cols-2">
					<SpecField path="command" label="Command">
						<Textarea
							mono
							rows={3}
							value={form.command}
							disabled={readOnly}
							placeholder={"node\ndist/server.js"}
							spellCheck={false}
							onChange={(e) => onChange({ ...form, command: e.target.value })}
						/>
					</SpecField>
					<SpecField path="args" label="Arguments">
						<Textarea
							mono
							rows={3}
							value={form.args}
							disabled={readOnly}
							placeholder={"--port\n8080"}
							spellCheck={false}
							onChange={(e) => onChange({ ...form, args: e.target.value })}
						/>
					</SpecField>
					<SpecField
						path="workdir"
						label="Working directory"
						helper="Absolute path inside the container."
					>
						<Input
							mono
							value={form.workdir}
							disabled={readOnly}
							placeholder="/app"
							autoComplete="off"
							onChange={(e) => onChange({ ...form, workdir: e.target.value })}
						/>
					</SpecField>
				</div>
			</Block>

			<Block
				title="Release command"
				description="Runs once on every deployment, in a short-lived container made from the new image with the same environment, linked databases and volumes, before the new version gets traffic. If it fails or runs out of time the deployment stops and the current version keeps serving. Rollbacks and restarts do not run it. Docker nodes only."
			>
				<div className="grid gap-5 sm:grid-cols-2">
					<SpecField
						path="releaseCommand"
						label="Release command"
						helper="Run without a shell, so quote arguments that contain spaces. Use sh -c '...' for pipes and variables. Make it safe to run again."
					>
						<Input
							mono
							value={form.releaseCommand}
							disabled={readOnly}
							placeholder="npx prisma db push"
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, releaseCommand: e.target.value })}
						/>
					</SpecField>
					<SpecField
						path="releaseTimeoutSec"
						label="Time limit (seconds)"
						helper={`Empty uses ${DEFAULT_RELEASE_TIMEOUT_SEC}. At most ${MAX_RELEASE_TIMEOUT_SEC}.`}
					>
						<Input
							mono
							inputMode="numeric"
							value={form.releaseTimeoutSec}
							disabled={readOnly}
							placeholder={String(DEFAULT_RELEASE_TIMEOUT_SEC)}
							autoComplete="off"
							onChange={(e) => onChange({ ...form, releaseTimeoutSec: e.target.value })}
						/>
					</SpecField>
				</div>
			</Block>

			<Block
				title="Identity"
				description="Who the process runs as and what it calls itself. The restricted security profile refuses user or group 0."
			>
				<div className="grid gap-5 sm:grid-cols-2">
					<SpecField
						path="user"
						label="User"
						helper="Numeric uid or uid:gid. Empty uses the user and group of the Security section."
					>
						<Input
							mono
							value={form.user}
							disabled={readOnly}
							placeholder="1000:1000"
							autoComplete="off"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, user: e.target.value })}
						/>
					</SpecField>
					<SpecField
						path="hostname"
						label="Hostname"
						helper="One DNS label. Empty keeps the container name."
					>
						<Input
							mono
							value={form.hostname}
							disabled={readOnly}
							placeholder="app-1"
							autoComplete="off"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, hostname: e.target.value })}
						/>
					</SpecField>
				</div>
			</Block>

			<Block
				title="Restart policy"
				description="What the engine does when the container exits. Kubernetes nodes only support always and unless stopped."
			>
				<SpecField path="restartPolicy" label="Restart policy" hideLabel>
					<Select
						options={RESTART_OPTIONS}
						value={form.restartPolicy}
						disabled={readOnly}
						onValueChange={(v) => onChange({ ...form, restartPolicy: v as RestartPolicy })}
					/>
				</SpecField>
			</Block>

			<Block
				title="Process limits"
				description={`Linux ulimits, up to ${MAX_ULIMITS}. The soft limit cannot be above the hard limit. Docker nodes only.`}
			>
				{form.ulimits.length === 0 ? (
					<EmptyHint>No limits set. The engine defaults apply, for example nofile.</EmptyHint>
				) : (
					<div className="flex flex-col gap-2">
						{form.ulimits.map((row, i) => (
							<div key={row.rid} className="flex flex-col gap-1">
								<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)_1.75rem]">
									<Select
										options={ULIMIT_OPTIONS}
										value={row.name}
										disabled={readOnly}
										onValueChange={(v) =>
											onChange({
												...form,
												ulimits: replaceAt(form.ulimits, i, {
													...row,
													name: v as (typeof ULIMIT_NAMES)[number],
												}),
											})
										}
									/>
									<Input
										mono
										inputMode="numeric"
										aria-label={`Limit ${i + 1} soft`}
										placeholder="soft"
										value={row.soft}
										disabled={readOnly}
										onChange={(e) =>
											onChange({
												...form,
												ulimits: replaceAt(form.ulimits, i, { ...row, soft: e.target.value }),
											})
										}
									/>
									<Input
										mono
										inputMode="numeric"
										aria-label={`Limit ${i + 1} hard`}
										placeholder="hard"
										value={row.hard}
										disabled={readOnly}
										onChange={(e) =>
											onChange({
												...form,
												ulimits: replaceAt(form.ulimits, i, { ...row, hard: e.target.value }),
											})
										}
									/>
									{readOnly ? null : (
										<RemoveRowButton
											label={`Remove limit ${i + 1}`}
											onClick={() => onChange({ ...form, ulimits: removeAt(form.ulimits, i) })}
										/>
									)}
								</div>
								<PathIssues path={`ulimits.${i}.name`} />
								<PathIssues path={`ulimits.${i}.soft`} />
								<PathIssues path={`ulimits.${i}.hard`} />
							</div>
						))}
					</div>
				)}
				{readOnly ? null : (
					<AddRowButton
						disabled={form.ulimits.length >= MAX_ULIMITS}
						onClick={() =>
							onChange({
								...form,
								ulimits: [
									...form.ulimits,
									{ rid: newRid(), name: "nofile", soft: "1024", hard: "65536" },
								],
							})
						}
					>
						Add limit
					</AddRowButton>
				)}
				<PathIssues path="ulimits" />
			</Block>

			<Block
				title="Extra networks"
				description={`Existing Docker networks to join next to the environment network, up to ${MAX_EXTRA_NETWORKS}. Networks of the platform (names starting with wcws-) and the bridge, host and none networks can never be joined. Docker nodes only.`}
			>
				{networksAllowed || form.extraNetworks.length > 0 ? (
					<>
						{networksAllowed ? null : (
							<p role="status" className="text-xs text-warn">
								Extra networks are turned off by the organization policy, so a deployment with these
								will be refused.
							</p>
						)}
						<div className="flex flex-col gap-2">
							{form.extraNetworks.map((row, i) => (
								<div key={row.rid} className="flex flex-col gap-1">
									<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2">
										<Input
											mono
											aria-label={`Network ${i + 1} name`}
											placeholder="shared-db"
											value={row.name}
											disabled={readOnly}
											autoCapitalize="none"
											spellCheck={false}
											onChange={(e) =>
												onChange({
													...form,
													extraNetworks: replaceAt(form.extraNetworks, i, {
														...row,
														name: e.target.value,
													}),
												})
											}
										/>
										{readOnly ? null : (
											<RemoveRowButton
												label={`Remove network ${i + 1}`}
												onClick={() =>
													onChange({ ...form, extraNetworks: removeAt(form.extraNetworks, i) })
												}
											/>
										)}
									</div>
									<PathIssues path={`extraNetworks.${i}`} />
								</div>
							))}
						</div>
						{readOnly || !networksAllowed ? null : (
							<AddRowButton
								disabled={form.extraNetworks.length >= MAX_EXTRA_NETWORKS}
								onClick={() =>
									onChange({
										...form,
										extraNetworks: [...form.extraNetworks, { rid: newRid(), name: "" }],
									})
								}
							>
								Add network
							</AddRowButton>
						)}
					</>
				) : (
					<EmptyHint>
						Joining extra networks is off. An organization owner can allow it in Settings, Policy.
					</EmptyHint>
				)}
				<PathIssues path="extraNetworks" />
			</Block>
		</div>
	);
}
