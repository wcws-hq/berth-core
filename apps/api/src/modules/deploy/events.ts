import { EventEmitter } from "node:events";
import type { DeploymentStatus } from "@wcws/shared";
import { publishPlatformEvent } from "../../events";

export type DeploymentEvent = {
	organizationId: string;
	deploymentId: string;
	serviceId: string;
	status: DeploymentStatus;
	error: string | null;
	at: string;
};

const CHANNEL = "deployment";
const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publishDeploymentEvent(event: DeploymentEvent): void {
	bus.emit(CHANNEL, event);
	if (event.status === "succeeded" || event.status === "failed" || event.status === "rolled_back") {
		publishPlatformEvent({
			kind: `deployment.${event.status}`,
			organizationId: event.organizationId,
			serviceId: event.serviceId,
			deploymentId: event.deploymentId,
			error: event.error,
			at: event.at,
		});
	}
}

/**
 * Status transitions as an async stream for SSE subscriptions. Events are only published by the
 * engine in this process, so a subscriber sees every transition from the moment it subscribes.
 */
export async function* subscribeDeploymentEvents(
	accept: (event: DeploymentEvent) => boolean,
	signal: AbortSignal | undefined,
): AsyncGenerator<DeploymentEvent> {
	const buffer: DeploymentEvent[] = [];
	let wake: (() => void) | null = null;
	const listener = (event: DeploymentEvent) => {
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
