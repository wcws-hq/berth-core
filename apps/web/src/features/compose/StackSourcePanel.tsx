import { ArrowsClockwise, Eye, GitBranch, PencilSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { CodeEditor } from "@/features/services/CodeEditor";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/code-block";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/ui/panel";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import type { StackDetail, StackDiff } from "./compose-model";
import { StackChangeView } from "./StackChangeView";
import {
	type ApplyOptions,
	applyBlockers,
	dependencyMap,
	draftFromStack,
	failureMessages,
	isPreviewStale,
	joinNames,
	previewSignature,
	removableNames,
	resultHeadline,
	type SourceDraft,
	type StackAbilities,
	sourceFacts,
	sourceUpdate,
	validateSourceDraft,
	whyDisabled,
} from "./stack-model";
import { type RedeployOutcome, useStackRedeploy } from "./use-stack-redeploy";

export interface StackSourcePanelProps {
	stack: StackDetail;
	abilities: StackAbilities;
	onRedeployed: (outcome: RedeployOutcome) => void;
}

export function StackSourcePanel({ stack, abilities, onRedeployed }: StackSourcePanelProps) {
	const [dialog, setDialog] = useState<{ autoPreview: boolean } | null>(null);
	const reason = whyDisabled(abilities, "update");
	const isGit = stack.sourceKind === "git";

	return (
		<Panel>
			<PanelHeader
				title="Compose file"
				description={
					isGit
						? "Read from the repository. Edit the ref or the path, or read it again to pick up new commits."
						: "The file this stack was created from."
				}
				actions={
					<>
						{isGit ? (
							<Tooltip content={reason ?? ""} disabled={reason === null}>
								<span>
									<Button
										size="sm"
										variant="outline"
										disabled={reason !== null}
										leadingIcon={<ArrowsClockwise className="size-3.5" />}
										onClick={() => setDialog({ autoPreview: true })}
									>
										Re-read from git
									</Button>
								</span>
							</Tooltip>
						) : null}
						<Tooltip content={reason ?? ""} disabled={reason === null}>
							<span>
								<Button
									size="sm"
									variant="secondary"
									disabled={reason !== null}
									leadingIcon={<PencilSimple className="size-3.5" />}
									onClick={() => setDialog({ autoPreview: false })}
								>
									Edit source
								</Button>
							</span>
						</Tooltip>
					</>
				}
			/>
			<PanelBody className="flex flex-col gap-4">
				<dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
					{sourceFacts(stack).map((f) => (
						<div key={f.label} className="flex items-baseline gap-2">
							<dt className="text-faint">{f.label}</dt>
							<dd className="num min-w-0 break-all text-fg">{f.value}</dd>
						</div>
					))}
				</dl>
				<CodeBlock
					code={stack.yaml}
					language="yaml"
					title="docker-compose.yml"
					lineNumbers
					maxHeight={420}
				/>
			</PanelBody>
			{dialog ? (
				<Dialog open onOpenChange={(open) => !open && setDialog(null)}>
					<EditSourceDialog
						stack={stack}
						abilities={abilities}
						autoPreview={dialog.autoPreview}
						onClose={() => setDialog(null)}
						onRedeployed={onRedeployed}
					/>
				</Dialog>
			) : null}
		</Panel>
	);
}

interface Previewed {
	signature: string;
	diff: StackDiff;
}

function OptionRow({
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
	onChange: (next: boolean) => void;
}) {
	return (
		<div className="flex items-start justify-between gap-6">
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

interface EditSourceDialogProps {
	stack: StackDetail;
	abilities: StackAbilities;
	autoPreview: boolean;
	onClose: () => void;
	onRedeployed: (outcome: RedeployOutcome) => void;
}

/**
 * Edit, preview, then apply. Apply only works on a preview of exactly what is in the editor: any later
 * edit makes the preview stale and the button waits for a new one.
 */
function EditSourceDialog({
	stack,
	abilities,
	autoPreview,
	onClose,
	onRedeployed,
}: EditSourceDialogProps) {
	const trpc = useTRPC();
	const apply = useStackRedeploy(stack.id);
	const diffCall = useMutation(trpc.compose.diff.mutationOptions());
	const [draft, setDraft] = useState<SourceDraft>(() => draftFromStack(stack));
	const [preview, setPreview] = useState<Previewed | null>(null);
	const [options, setOptions] = useState<ApplyOptions>({ prune: false, deploy: abilities.deploy });
	const [failure, setFailure] = useState<Record<string, string>>({});

	const isGit = stack.sourceKind === "git";
	const errors = validateSourceDraft(stack, draft);
	const invalid = Object.keys(errors).length > 0;
	const source = sourceUpdate(stack, draft);
	const signature = previewSignature(stack.id, source);
	const current = preview && !isPreviewStale(preview.signature, signature) ? preview.diff : null;
	const stale = preview !== null && current === null;
	const blockers = current ? applyBlockers(current, options, abilities) : [];
	const removable = current ? removableNames(current) : [];
	const busy = apply.isPending;

	function edit(patch: Partial<SourceDraft>) {
		setDraft((d) => ({ ...d, ...patch }));
		setFailure({});
	}

	function runPreview() {
		setFailure({});
		diffCall.mutate(
			{ id: stack.id, source },
			{
				onSuccess: (diff) => setPreview({ signature, diff }),
				onError: (e) => setFailure(failureMessages(apiError(e), "preview")),
			},
		);
	}

	// Reading again from git starts with a preview of what the repository has now.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once when the dialog opens
	useEffect(() => {
		if (autoPreview) runPreview();
	}, []);

	function submit() {
		if (!current) return;
		setFailure({});
		apply.mutate(
			{
				source,
				prune: options.prune,
				deploy: options.deploy,
				dependsOn: dependencyMap(current.services),
			},
			{
				onSuccess: (outcome) => {
					toast.success(resultHeadline(outcome.result));
					onClose();
					onRedeployed(outcome);
				},
				onError: (e) => setFailure(failureMessages(apiError(e), "apply")),
			},
		);
	}

	return (
		<DialogContent
			size="xl"
			title="Edit source"
			description={
				isGit
					? "Change where the compose file is read from, preview what that changes, then apply."
					: "Edit the compose file, preview what changes, then apply."
			}
		>
			<div className="flex flex-col gap-5">
				{isGit ? (
					<div className="flex flex-col gap-4">
						<p className="flex items-center gap-2 text-xs text-muted">
							<GitBranch aria-hidden className="size-3.5 text-faint" />
							<span>
								The file lives in the repository, so it is read-only here. Applying reads it again
								from git.
							</span>
						</p>
						<div className="grid gap-3 sm:grid-cols-2">
							<Field label="Ref" error={errors.ref ?? failure.ref ?? null}>
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									value={draft.ref}
									disabled={busy}
									onChange={(e) => edit({ ref: e.target.value })}
								/>
							</Field>
							<Field
								label="Compose file path"
								error={errors.composePath ?? failure.composePath ?? null}
							>
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									value={draft.composePath}
									disabled={busy}
									onChange={(e) => edit({ composePath: e.target.value })}
								/>
							</Field>
						</div>
					</div>
				) : (
					<Field
						label="Compose file"
						hideLabel
						error={errors.yaml ?? failure["source.yaml"] ?? failure.yaml ?? null}
					>
						<CodeEditor
							label="Compose file"
							value={draft.yaml}
							onChange={(yaml) => edit({ yaml })}
							disabled={busy}
							invalid={errors.yaml !== undefined}
							minLines={12}
							maxLines={24}
						/>
					</Field>
				)}

				{failure[""] ? <FormAlert>{failure[""]}</FormAlert> : null}
				{stale ? (
					<FormAlert tone="warn">
						You changed the source after the last preview. Preview again before applying.
					</FormAlert>
				) : null}

				{current ? (
					<>
						<StackChangeView diff={current} />
						<fieldset className="flex flex-col gap-4 border-t pt-4" disabled={busy}>
							<legend className="sr-only">Apply options</legend>
							<OptionRow
								id="apply-prune"
								label="Remove services that are no longer in the file"
								help={
									removable.length > 0
										? `Takes ${joinNames(removable)} off the nodes and deletes the service. Volumes are kept. Otherwise they keep running.`
										: "Takes the workloads of services that left the file off the nodes. Volumes are kept. No service has left the file right now."
								}
								checked={options.prune}
								disabled={!abilities.remove}
								onChange={(prune) => setOptions((o) => ({ ...o, prune }))}
							/>
							<OptionRow
								id="apply-deploy"
								label="Deploy after applying"
								help="Rolls every service out in dependency order once the changes are stored."
								checked={options.deploy}
								disabled={!abilities.deploy}
								onChange={(deploy) => setOptions((o) => ({ ...o, deploy }))}
							/>
							{!abilities.remove || !abilities.deploy ? (
								<p className="text-xs text-faint">
									Options you lack permission for are switched off.
								</p>
							) : null}
						</fieldset>
						{blockers.length > 0 ? (
							<FormAlert tone="warn">
								<ul className="flex flex-col gap-1">
									{blockers.map((b) => (
										<li key={b}>{b}</li>
									))}
								</ul>
							</FormAlert>
						) : null}
					</>
				) : null}

				<DialogFooter>
					{current ? null : (
						<p className="mr-auto text-xs text-muted">Preview the changes before you apply them.</p>
					)}
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						variant="secondary"
						disabled={invalid || busy}
						loading={diffCall.isPending}
						loadingLabel="Reading"
						leadingIcon={<Eye className="size-4" />}
						onClick={runPreview}
					>
						Preview changes
					</Button>
					<Button
						variant="primary"
						disabled={current === null || blockers.length > 0 || diffCall.isPending}
						loading={busy}
						loadingLabel="Applying"
						onClick={submit}
					>
						{options.deploy ? "Apply and deploy" : "Apply"}
					</Button>
				</DialogFooter>
			</div>
		</DialogContent>
	);
}
