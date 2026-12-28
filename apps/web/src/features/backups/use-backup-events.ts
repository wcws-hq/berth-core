import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { useState } from "react";
import { useTRPC } from "@/lib/trpc";
import { toast } from "@/ui/toast";
import { type BackupEventView, currentRestore } from "./backup-model";
import type { BackupKind } from "./volume-backup-model";

/**
 * Subscribes to `backup.events` (SSE). Every event refreshes the run and database lists, and a restore
 * that ends announces its outcome. The returned `restore` is the latest restore: the live event, or
 * the run row when the page was opened (or the stream dropped) while it was running. `kind` narrows it to
 * database or volume restores, so a database page does not show the restore of a volume of the same service.
 */
export function useBackupEvents(
	serviceId?: string,
	kind?: BackupKind,
): {
	restore: BackupEventView | null;
	connected: boolean;
} {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [event, setEvent] = useState<BackupEventView | null>(null);
	const scope = serviceId ? { serviceId } : {};
	const wanted = (volume: string | null | undefined) =>
		kind === undefined || (kind === "volume") === (volume !== null && volume !== undefined);

	const runs = useQuery(
		trpc.backup.runs.list.queryOptions({ limit: 50, ...scope, ...(kind ? { kind } : {}) }),
	);
	const subscription = useSubscription(
		trpc.backup.events.subscriptionOptions(scope, {
			onData: (next) => {
				if (next.kind === "restore" && wanted(next.volume)) {
					setEvent(next);
					const what = next.volume ? `Restore of volume ${next.volume}` : "Restore";
					if (next.status === "succeeded") toast.success(`${what} finished`);
					else if (next.status === "failed") {
						toast.error(`${what} failed`, next.error ? { description: next.error } : undefined);
					}
				}
				void queryClient.invalidateQueries(trpc.backup.runs.pathFilter());
				void queryClient.invalidateQueries(trpc.database.list.pathFilter());
			},
		}),
	);
	return {
		restore: currentRestore(event, runs.data?.items ?? []),
		connected: subscription.status === "pending",
	};
}
