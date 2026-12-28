import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { FormAlert } from "@/features/org/shared-ui";
import { formatBytes } from "@/features/runtime/metrics-model";
import { absoluteTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { toast } from "@/ui/toast";
import { type BackupKind, restoreCopy, restoreGuard } from "./volume-backup-model";

export interface RestoreTarget {
	id: string;
	kind: BackupKind;
	serviceName: string;
	/** The volume of a volume backup. */
	volumeName: string | null;
	/** Whether the service is known to be stopped; null when the page does not know. */
	serviceStopped: boolean | null;
	startedAt: string;
	sizeBytes: number | null;
}

/**
 * Restoring replaces data with the backup, so it is guarded. A database always needs its name typed. A volume
 * needs the service stopped, or the service name typed. The API repeats the check, and the call returns once
 * the restore has started, not when it is done.
 */
export function RestoreDialog({
	run,
	onOpenChange,
}: {
	run: RestoreTarget | null;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const restore = useMutation(trpc.backup.restore.mutationOptions());

	const copy = run
		? restoreCopy({ kind: run.kind, serviceName: run.serviceName, volumeName: run.volumeName })
		: null;
	// The typed phrase is collected by the dialog; the guard decides what must be typed.
	const guard = run
		? restoreGuard({
				kind: run.kind,
				serviceName: run.serviceName,
				serviceStopped: run.serviceStopped,
				typed: run.serviceName,
			})
		: null;

	return (
		<ConfirmAction
			open={run !== null}
			onOpenChange={onOpenChange}
			title={copy?.title ?? "Restore"}
			description={
				run ? (
					<>
						Backup from <span className="num text-fg">{absoluteTime(run.startedAt)}</span>
						{run.sizeBytes === null ? null : (
							<>
								{" "}
								(<span className="num text-fg">{formatBytes(run.sizeBytes)}</span>)
							</>
						)}
						.
					</>
				) : undefined
			}
			confirmLabel={copy?.confirmLabel ?? "Restore"}
			{...(guard?.requireText ? { requireText: guard.requireText } : {})}
			onConfirm={async () => {
				if (!run || !guard) return;
				await restore.mutateAsync({
					runId: run.id,
					...(guard.confirm ? { confirm: guard.confirm } : {}),
				});
				void queryClient.invalidateQueries(trpc.backup.pathFilter());
				void queryClient.invalidateQueries(trpc.database.pathFilter());
				// The restore runs on the node for as long as it takes; the banner and a toast report the end.
				toast.info("Restore started", { description: run.serviceName });
			}}
		>
			<FormAlert>
				<p className="font-medium">{copy?.warningTitle}</p>
				<p className="mt-1 text-xs leading-relaxed opacity-90">{copy?.warning}</p>
			</FormAlert>
			{run?.kind === "volume" && guard && !guard.requiresName ? (
				<p className="text-xs text-muted">
					<span className="num text-fg">{run.serviceName}</span> is stopped, so the files can be
					replaced without typing its name.
				</p>
			) : null}
		</ConfirmAction>
	);
}
