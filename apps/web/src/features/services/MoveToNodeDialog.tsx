import { ArrowsLeftRight, Warning } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { MOVE_DATA_NOTICE, MOVE_FLOW_NOTICE, moveTargets, resolveTarget } from "./move-model";
import { useNodeOptions } from "./use-nodes";

export interface MoveToNodeDialogProps {
	serviceId: string;
	serviceName: string;
	currentNodeId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called with the queued deployment, so the caller can open its live view. */
	onStarted: (deploymentId: string) => void;
}

/** Pick another node and queue a move. The data warning is on screen before the button is reachable. */
export function MoveToNodeDialog({
	serviceId,
	serviceName,
	currentNodeId,
	open,
	onOpenChange,
	onStarted,
}: MoveToNodeDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const nodes = useNodeOptions();
	const move = useMutation(trpc.service.moveToNode.mutationOptions());
	const [chosen, setChosen] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const targets = useMemo(
		() => moveTargets(nodes.options, currentNodeId),
		[nodes.options, currentNodeId],
	);
	const selected = resolveTarget(targets, chosen);

	useEffect(() => {
		if (open) {
			setChosen(null);
			setError(null);
		}
	}, [open]);

	async function submit() {
		if (!selected) return;
		setError(null);
		try {
			const result = await move.mutateAsync({ id: serviceId, targetNodeId: selected.id });
			void queryClient.invalidateQueries(trpc.deployment.pathFilter());
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			const toastOptions = { description: result.warnings.join(" "), duration: 12_000 };
			if (result.warnings.length > 0)
				toast.warn(`Moving ${serviceName} to ${selected.name}`, toastOptions);
			else toast.success(`Moving ${serviceName} to ${selected.name}`);
			onOpenChange(false);
			onStarted(result.deploymentId);
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={`Move ${serviceName} to another node`}
				description={MOVE_FLOW_NOTICE}
				size="md"
			>
				<div
					role="note"
					className="mb-4 flex gap-2 rounded-md border border-warn/40 bg-warn/10 p-3 text-[13px] text-fg"
				>
					<Warning weight="fill" className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
					<p>{MOVE_DATA_NOTICE}</p>
				</div>
				{nodes.loading ? (
					<Skeleton className="h-9 w-full" />
				) : !nodes.available ? (
					<p className="text-[13px] text-muted">The node list is not available to you.</p>
				) : targets.length === 0 ? (
					<p className="text-[13px] text-muted">There is no other node this service can move to.</p>
				) : (
					<Field label="Target node" helper="Offline and not yet connected nodes cannot be chosen.">
						<Select
							options={targets.map((t) => ({
								value: t.id,
								label: t.name,
								hint: t.hint,
								disabled: t.disabled,
							}))}
							value={selected?.id}
							onValueChange={setChosen}
							placeholder="Choose a node"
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
						loading={move.isPending}
						leadingIcon={<ArrowsLeftRight className="size-4" />}
						onClick={() => void submit()}
					>
						Move service
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
