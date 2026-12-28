import { ArrowUUpLeft } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";

export interface RollbackDialogProps {
	serviceId: string;
	serviceName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Revision to select first, for example the one of the deployment being viewed. */
	preselectRevisionId?: string;
	onStarted: (deploymentId: string) => void;
}

/** Pick one of the revisions that deployed successfully before and queue a rollback to it. */
export function RollbackDialog({
	serviceId,
	serviceName,
	open,
	onOpenChange,
	preselectRevisionId,
	onStarted,
}: RollbackDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const targets = useInfiniteQuery(
		trpc.deployment.rollbackTargets.infiniteQueryOptions(
			{ serviceId, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: open },
		),
	);
	const items = useMemo(() => targets.data?.pages.flatMap((p) => p.items) ?? [], [targets.data]);
	const rollback = useMutation(trpc.service.rollback.mutationOptions());
	const [chosen, setChosen] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (open) {
			setChosen(null);
			setError(null);
		}
	}, [open]);

	const firstUsable = items.find((i) => !i.active);
	const selected =
		items.find((i) => i.revisionId === chosen && !i.active) ??
		items.find((i) => i.revisionId === preselectRevisionId && !i.active) ??
		firstUsable;

	const options = items.map((i) => ({
		value: i.revisionId,
		label: `Revision #${i.revision}${i.note ? `: ${i.note}` : ""}`,
		hint: i.active
			? "Running now"
			: i.deployedAt
				? `Deployed ${relativeTime(i.deployedAt)}`
				: undefined,
		disabled: i.active,
	}));

	async function submit() {
		if (!selected) return;
		setError(null);
		try {
			const result = await rollback.mutateAsync({ id: serviceId, revisionId: selected.revisionId });
			void queryClient.invalidateQueries(trpc.deployment.pathFilter());
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			toast.success("Rollback queued", {
				description: `${serviceName} to revision #${selected.revision}`,
			});
			onOpenChange(false);
			onStarted(result.deploymentId);
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={`Roll back ${serviceName}`}
				description="Creates a new revision that copies the one you pick, saves it as the current settings, and deploys it with the image it last ran. Later deploys keep the rolled-back settings, and the history keeps every revision."
				size="md"
			>
				{targets.isPending ? (
					<Skeleton className="h-9 w-full" />
				) : targets.isError ? (
					<p role="alert" className="text-[13px] text-danger">
						{apiError(targets.error).message}
					</p>
				) : items.length === 0 || !firstUsable ? (
					<p className="text-[13px] text-muted">
						There is no earlier revision that deployed successfully, so there is nothing to roll
						back to.
					</p>
				) : (
					<Field
						label="Roll back to"
						helper="Only revisions that deployed successfully before are listed."
					>
						<Select
							options={options}
							value={selected?.revisionId}
							onValueChange={setChosen}
							placeholder="Choose a revision"
						/>
					</Field>
				)}
				{error ? (
					<p role="alert" className="mt-3 text-[13px] text-danger">
						{error}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button
						variant="primary"
						disabled={!selected}
						loading={rollback.isPending}
						leadingIcon={<ArrowUUpLeft className="size-4" />}
						onClick={() => void submit()}
					>
						Roll back
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
