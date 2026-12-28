import { ArrowSquareOut, ArrowsClockwise, CloudArrowDown } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ImageUpdateView } from "@wcws/shared";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { toast } from "@/ui/toast";
import { absoluteTime, relativeTime } from "./format";
import {
	canUpdateNow,
	hasImageUpdate,
	type ImageUpdateKind,
	imageUpdateHeadline,
	imageUpdateText,
	UPDATE_NOTE,
	updateConfirmCopy,
} from "./image-update-model";

/** A quiet marker that the registry now serves a different image for the tag. Nothing for any other state. */
export function ImageUpdateBadge({ update }: { update: ImageUpdateView | null | undefined }) {
	if (!hasImageUpdate(update)) return null;
	return (
		<Badge size="sm" title="The registry serves a newer image for this tag">
			Update available
		</Badge>
	);
}

/** One compact row on a detail page: what the last check found, a way to check again, and Update now. */
export function ImageUpdatePanel({
	serviceId,
	serviceName,
	kind,
	update,
}: {
	serviceId: string;
	serviceName: string;
	kind: ImageUpdateKind;
	update: ImageUpdateView | null | undefined;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const [confirming, setConfirming] = useState(false);
	const check = useMutation(trpc.service.checkImageUpdate.mutationOptions());
	const deploy = useMutation(trpc.service.deploy.mutationOptions());

	if (!update) return null;

	const refresh = () => {
		void queryClient.invalidateQueries(trpc.service.pathFilter());
		void queryClient.invalidateQueries(trpc.database.pathFilter());
		void queryClient.invalidateQueries(trpc.deployment.pathFilter());
	};

	async function runCheck() {
		try {
			await check.mutateAsync({ id: serviceId });
			refresh();
		} catch (e) {
			toast.error("Could not check for updates", { description: apiError(e).message });
		}
	}

	async function runUpdate() {
		try {
			const result = await deploy.mutateAsync({ id: serviceId, note: UPDATE_NOTE });
			refresh();
			toast.success("Update queued", {
				description: `${serviceName}, revision ${result.revision}`,
			});
			void navigate(`/deployments/${result.deploymentId}`);
		} catch (e) {
			toast.error("Could not start the update", { description: apiError(e).message });
		}
	}

	const copy = updateConfirmCopy(kind, serviceName, update.image);
	return (
		<section
			aria-label="Image updates"
			className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-lg border border-line px-4 py-3"
		>
			<div className="min-w-0 flex-1 basis-80">
				<p className="flex flex-wrap items-center gap-x-2 text-[13px] font-medium text-fg">
					{imageUpdateHeadline(update)}
					<span className="num truncate text-xs font-normal text-muted">{update.image}</span>
				</p>
				<p className="mt-0.5 text-xs leading-relaxed text-muted">{imageUpdateText(update)}</p>
				<p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-faint">
					{update.checkedAt ? (
						<span title={absoluteTime(update.checkedAt)}>
							Checked {relativeTime(update.checkedAt)}
						</span>
					) : null}
					{update.releaseNotesUrl ? (
						<a
							href={update.releaseNotesUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 rounded-xs text-muted underline-offset-4 hover:text-fg hover:underline focus-ring"
						>
							Release notes
							<ArrowSquareOut aria-hidden className="size-3" />
						</a>
					) : null}
				</p>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				<Button
					variant="outline"
					size="sm"
					loading={check.isPending}
					leadingIcon={<ArrowsClockwise className="size-3.5" />}
					onClick={() => void runCheck()}
				>
					Check for updates
				</Button>
				{canUpdateNow(update, can("service:deploy")) ? (
					<Button
						variant="primary"
						size="sm"
						leadingIcon={<CloudArrowDown className="size-3.5" />}
						onClick={() => setConfirming(true)}
					>
						Update now
					</Button>
				) : null}
			</div>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={copy.title}
				description={copy.description}
				confirmLabel="Update now"
				onConfirm={runUpdate}
			/>
		</section>
	);
}
