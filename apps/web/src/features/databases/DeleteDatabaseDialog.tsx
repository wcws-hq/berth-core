import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { FormAlert } from "@/features/org/shared-ui";
import { useTRPC } from "@/lib/trpc";
import { Checkbox } from "@/ui/checkbox";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { toast } from "@/ui/toast";
import { toDeleteBody } from "./database-model";

export interface DeleteDatabaseDialogProps {
	database: { id: string; name: string };
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onDeleted?: () => void;
}

export function DeleteDatabaseDialog({
	database,
	open,
	onOpenChange,
	onDeleted,
}: DeleteDatabaseDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [purge, setPurge] = useState<"keep" | "purge">("keep");
	const [force, setForce] = useState(false);
	const remove = useMutation(trpc.database.delete.mutationOptions());

	return (
		<ConfirmAction
			open={open}
			onOpenChange={(next) => {
				if (!next) {
					setPurge("keep");
					setForce(false);
				}
				onOpenChange(next);
			}}
			title={`Delete ${database.name}?`}
			description="The database is stopped and removed from its node, and every service that connects to it loses it."
			confirmLabel={purge === "purge" ? "Delete database and data" : "Delete database"}
			requireText={database.name}
			onConfirm={async () => {
				const result = await remove.mutateAsync(
					toDeleteBody(database.id, database.name, { purgeVolumes: purge === "purge", force }),
				);
				void queryClient.invalidateQueries(trpc.database.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.backup.pathFilter());
				if (result.teardownError) {
					toast.warn("Record deleted, workload may still run", {
						description: result.teardownError,
					});
				} else {
					toast.success(`${database.name} deleted`);
				}
				onDeleted?.();
			}}
		>
			<RadioGroup
				value={purge}
				onValueChange={(v) => setPurge(v as "keep" | "purge")}
				aria-label="Data"
			>
				<RadioItem
					value="keep"
					label="Keep the data volume"
					description="The workload is removed. The volume and generated credentials stay on the node."
				/>
				<RadioItem
					value="purge"
					label="Delete the data volume and credentials too"
					description="Everything stored in this database is destroyed and cannot be recovered."
				/>
			</RadioGroup>
			{purge === "purge" ? (
				<FormAlert>
					This destroys all data in <span className="num">{database.name}</span>. Backups already
					stored elsewhere are not touched.
				</FormAlert>
			) : null}
			<div className="flex items-start gap-2.5">
				<Checkbox
					id="force-delete"
					checked={force}
					onCheckedChange={(v) => setForce(v === true)}
					className="mt-0.5"
				/>
				<label htmlFor="force-delete" className="text-xs leading-relaxed text-muted">
					Remove the record even if the node cannot be reached. The workload may keep running there.
				</label>
			</div>
		</ConfirmAction>
	);
}
