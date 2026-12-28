import { Warning } from "@phosphor-icons/react";
import { Button } from "@/ui/button";
import { Dialog, DialogContent } from "@/ui/dialog";
import { DeployProgress } from "../templates/DeployProgress";
import { resultSentences } from "./stack-model";
import type { RedeployOutcome } from "./use-stack-redeploy";

export interface StackOutcomeDialogProps {
	outcome: RedeployOutcome | null;
	projectId: string;
	environmentId: string;
	stackName: string;
	onClose: () => void;
}

/** What a redeploy or an applied edit did, and the rollout of the services when it deployed. */
export function StackOutcomeDialog({
	outcome,
	projectId,
	environmentId,
	stackName,
	onClose,
}: StackOutcomeDialogProps) {
	return (
		<Dialog open={outcome !== null} onOpenChange={(open) => !open && onClose()}>
			{outcome ? (
				<Body
					outcome={outcome}
					projectId={projectId}
					environmentId={environmentId}
					stackName={stackName}
					onClose={onClose}
				/>
			) : null}
		</Dialog>
	);
}

function Body({
	outcome,
	projectId,
	environmentId,
	stackName,
	onClose,
}: Omit<StackOutcomeDialogProps, "outcome"> & { outcome: RedeployOutcome }) {
	const { result } = outcome;
	const rolling = result.deployments.length > 0 && outcome.services.length > 0;
	return (
		<DialogContent
			size="lg"
			title={rolling ? `Redeploying ${stackName}` : "Changes saved"}
			description={
				rolling
					? "Services start in dependency order. You can close this and follow them on the stack page."
					: undefined
			}
		>
			<div className="flex flex-col gap-5">
				<ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13px] leading-relaxed text-muted marker:text-faint">
					{resultSentences(result).map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
				{result.warnings.length > 0 ? (
					<ul className="flex flex-col gap-1.5">
						{result.warnings.map((w) => (
							<li
								key={`${w.service ?? ""}:${w.construct}:${w.reason}`}
								className="flex items-start gap-2 text-xs text-muted"
							>
								<Warning aria-hidden weight="fill" className="mt-0.5 size-3.5 shrink-0 text-warn" />
								<span>
									<span className="num text-fg">
										{w.service ? `${w.service}: ` : ""}
										{w.construct}
									</span>{" "}
									{w.reason}
								</span>
							</li>
						))}
					</ul>
				) : null}
				{rolling ? (
					<DeployProgress
						projectId={projectId}
						environmentId={environmentId}
						services={outcome.services}
						queued={result.deployments}
						notes={result.notes}
						secretNames={[]}
						replayed={false}
						ignore={outcome.ignore}
						onClose={onClose}
					/>
				) : (
					<div className="flex justify-end">
						<Button variant="primary" onClick={onClose}>
							Done
						</Button>
					</div>
				)}
			</div>
		</DialogContent>
	);
}
