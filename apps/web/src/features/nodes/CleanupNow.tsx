import { Broom, MagnifyingGlass } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PruneTargets } from "@wcws/shared";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { toast } from "@/ui/toast";
import {
	canRunPrune,
	defaultCleanupForm,
	type PruneSummary,
	selectedTargetLabels,
	summarizePrune,
	toPruneBody,
	VOLUME_CONFIRM_TEXT,
} from "./cleanup-model";
import { PruneSummaryView } from "./PruneSummaryView";
import { PruneTargetPicker } from "./PruneTargetPicker";

interface Preview {
	targets: PruneTargets;
	summary: PruneSummary;
}

/**
 * One-off cleanup. A dry run lists what would go; only a preview made with the targets as they are now
 * unlocks the real run, and unused volumes also need their confirmation phrase typed.
 */
export function CleanupNow({
	nodeId,
	nodeName,
	online,
	canBuild,
	canRun,
}: {
	nodeId: string;
	nodeName: string;
	online: boolean;
	canBuild: boolean;
	canRun: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [targets, setTargets] = useState<PruneTargets>(() => defaultCleanupForm().targets);
	const [preview, setPreview] = useState<Preview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	const dryRun = useMutation(trpc.node.prune.mutationOptions());
	const run = useMutation(trpc.node.prune.mutationOptions());

	function change(next: PruneTargets) {
		setTargets(next);
		setPreview(null);
		setError(null);
	}

	async function runPreview() {
		setError(null);
		try {
			const result = await dryRun.mutateAsync(toPruneBody(nodeId, targets, { dryRun: true }));
			if (result.preview === null) throw new Error("The server returned no preview.");
			setPreview({ targets: { ...targets }, summary: summarizePrune(result.preview) });
		} catch (e) {
			setPreview(null);
			setError(apiError(e).message);
		}
	}

	const labels = selectedTargetLabels(targets);
	const phrase = targets.unusedVolumes ? VOLUME_CONFIRM_TEXT : "";

	return (
		<section aria-label="Clean up now" className="flex flex-col gap-5">
			<div>
				<h3 className="text-[14px] font-medium tracking-tight text-fg">Clean up now</h3>
				<p className="mt-1 max-w-[62ch] text-[13px] leading-relaxed text-muted">
					Nothing a container uses is ever removed, and nothing younger than an hour. Untagged
					images go whether or not Berth built them, because build leftovers carry no label.
					Everything else is only removed if Berth created it. Preview first to see exactly what
					would be removed.
				</p>
			</div>
			<PruneTargetPicker value={targets} onChange={change} canBuild={canBuild} disabled={!canRun} />
			{error ? <FormAlert>{error}</FormAlert> : null}
			{canRun ? (
				<div className="flex flex-wrap items-center gap-3">
					<Button
						variant="outline"
						disabled={!online || labels.length === 0}
						loading={dryRun.isPending}
						loadingLabel="Previewing"
						leadingIcon={<MagnifyingGlass className="size-4" />}
						onClick={() => void runPreview()}
					>
						Preview cleanup
					</Button>
					{online ? null : <span className="text-xs text-muted">The server is offline.</span>}
				</div>
			) : null}
			{preview ? (
				<div className="flex flex-col gap-4 border-t pt-5">
					<PruneSummaryView summary={preview.summary} />
					{canRun && !preview.summary.empty ? (
						<>
							{targets.unusedVolumes ? (
								<FormAlert>
									<p className="font-medium">Unused volumes are deleted for good.</p>
									<p className="mt-1 text-xs leading-relaxed opacity-90">
										Their data cannot be recovered. Back it up first if you might need it.
									</p>
								</FormAlert>
							) : null}
							<div>
								<Button
									variant="danger"
									leadingIcon={<Broom className="size-4" />}
									onClick={() => setConfirming(true)}
								>
									Run cleanup
								</Button>
							</div>
						</>
					) : null}
				</div>
			) : null}
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				title={`Clean up ${nodeName}?`}
				description={
					preview ? `${preview.summary.headline.replace("Would remove", "This removes")}.` : ""
				}
				confirmLabel="Remove now"
				{...(phrase === "" ? {} : { requireText: phrase })}
				onConfirm={async () => {
					if (!preview || !canRunPrune(targets, preview.targets, phrase)) {
						throw new Error("Preview the cleanup again before running it.");
					}
					await run.mutateAsync(toPruneBody(nodeId, targets, { dryRun: false, typed: phrase }));
					void queryClient.invalidateQueries(trpc.node.cleanupRuns.pathFilter());
					void queryClient.invalidateQueries(trpc.node.resources.pathFilter());
					setPreview(null);
					toast.info("Cleanup started", { description: labels.join(", ") });
				}}
			>
				<p className="text-xs leading-relaxed text-muted">
					Removing: <span className="text-fg">{labels.join(", ")}</span>. The cleanup runs on the
					server and appears in the history below.
				</p>
			</ConfirmAction>
		</section>
	);
}
