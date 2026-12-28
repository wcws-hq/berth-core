import { EventEmitter } from "node:events";
import { publishPlatformEvent } from "../../events";

export type BackupEvent = {
	organizationId: string;
	kind: "backup" | "restore";
	/** The `backup_run` row; for a restore, the run being restored. */
	runId: string;
	serviceId: string;
	/** The volume a volume backup or restore is about; null or absent for databases. */
	volume?: string | null;
	status: "running" | "succeeded" | "failed";
	error: string | null;
	at: string;
};

const CHANNEL = "backup";
const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publishBackupEvent(event: BackupEvent): void {
	bus.emit(CHANNEL, event);
	if (event.status !== "running") {
		publishPlatformEvent({
			kind: `${event.kind}.${event.status}`,
			organizationId: event.organizationId,
			serviceId: event.serviceId,
			runId: event.runId,
			volume: event.volume ?? null,
			error: event.error,
			at: event.at,
		});
	}
}

/**
 * Backup and restore progress as an async stream for SSE subscriptions. Events come from this
 * process only, so a subscriber sees every transition from the moment it subscribes.
 */
export async function* subscribeBackupEvents(
	accept: (event: BackupEvent) => boolean,
	signal: AbortSignal | undefined,
): AsyncGenerator<BackupEvent> {
	const buffer: BackupEvent[] = [];
	let wake: (() => void) | null = null;
	const listener = (event: BackupEvent) => {
		if (!accept(event)) return;
		buffer.push(event);
		wake?.();
	};
	const onAbort = () => wake?.();
	bus.on(CHANNEL, listener);
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (!signal?.aborted) {
			const next = buffer.shift();
			if (next) {
				yield next;
				continue;
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			wake = resolve;
			await promise;
			wake = null;
		}
	} finally {
		bus.off(CHANNEL, listener);
		signal?.removeEventListener("abort", onAbort);
	}
}
