import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import type { StackDetail } from "./compose-model";
import { DEFAULT_DELETE, type DeleteOptions, deleteSentence, friendlyError } from "./stack-model";

export interface StackDeleteDialogProps {
	stack: Pick<StackDetail, "id" | "name" | "services">;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onDeleted: () => void;
}

export function StackDeleteDialog(props: StackDeleteDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ stack, onOpenChange, onDeleted }: StackDeleteDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [typed, setTyped] = useState("");
	const [options, setOptions] = useState<DeleteOptions>(DEFAULT_DELETE);
	const [error, setError] = useState<string | null>(null);
	const remove = useMutation(
		trpc.compose.delete.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.compose.list.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.deployment.pathFilter());
				toast.success(`Deleted ${stack.name}`);
				onOpenChange(false);
				onDeleted();
			},
			onError: (e) => {
				const info = apiError(e);
				setError(friendlyError(info, "delete"));
			},
		}),
	);
	const locked = typed !== stack.name;

	function submit(e: FormEvent) {
		e.preventDefault();
		if (locked) return;
		setError(null);
		remove.mutate({ id: stack.id, ...options });
	}

	return (
		<DialogContent
			size="md"
			title="Delete this stack"
			description={deleteSentence(stack.services.length, options)}
		>
			<form onSubmit={submit} className="flex flex-col gap-5" aria-label="Delete stack">
				{error ? <FormAlert>{error}</FormAlert> : null}
				<fieldset className="flex flex-col gap-4" disabled={remove.isPending}>
					<legend className="sr-only">Delete options</legend>
					<div className="flex items-start justify-between gap-6">
						<div>
							<label htmlFor="delete-purge" className="text-[13px] font-medium text-fg">
								Also delete volume data
							</label>
							<p className="mt-0.5 text-xs text-muted">
								Removes the data stored in the volumes of every service. This cannot be undone.
							</p>
						</div>
						<Switch
							id="delete-purge"
							checked={options.purgeVolumes}
							onCheckedChange={(purgeVolumes) => setOptions((o) => ({ ...o, purgeVolumes }))}
						/>
					</div>
					<div className="flex items-start justify-between gap-6">
						<div>
							<label htmlFor="delete-force" className="text-[13px] font-medium text-fg">
								Force when a node is offline
							</label>
							<p className="mt-0.5 text-xs text-muted">
								Deletes the records even if a workload cannot be taken off its node. Anything left
								on that node has to be cleaned up by hand.
							</p>
						</div>
						<Switch
							id="delete-force"
							checked={options.force}
							onCheckedChange={(force) => setOptions((o) => ({ ...o, force }))}
						/>
					</div>
				</fieldset>
				<div className="flex flex-col gap-2">
					<label htmlFor="delete-confirm" className="text-xs text-muted">
						Type <span className="num text-fg">{stack.name}</span> to confirm
					</label>
					<Input
						id="delete-confirm"
						mono
						autoComplete="off"
						value={typed}
						disabled={remove.isPending}
						onChange={(e) => setTyped(e.target.value)}
					/>
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={remove.isPending}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						type="submit"
						variant="danger"
						disabled={locked}
						loading={remove.isPending}
						loadingLabel="Deleting"
					>
						Delete stack
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
