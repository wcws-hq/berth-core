import { getLogger } from "@wcws/logger";
import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { tryGetGatewayHub } from "../gateway/hub";
import type { AutoscaleRuntime } from "./actions";
import { AutoscaleLoop, type AutoscaleOptions, onNodeStatus } from "./loop";
import { autoscaleRouter } from "./router";

const log = getLogger("autoscale");

export const module = defineModule({ name: "autoscale", router: autoscaleRouter });

/**
 * Start the autoscale loop and the listener that notices a woken service. Call once at startup after the gateway is
 * installed; `await handle.stop()` on shutdown. Safe to run on several API instances at once.
 */
export function startAutoscale(
	deps: Deps,
	options: Partial<AutoscaleOptions> = {},
): { stop(): Promise<void> } {
	const rt: AutoscaleRuntime = { db: deps.db, hub: tryGetGatewayHub, now: () => new Date() };
	const loop = new AutoscaleLoop(rt, options);
	const off =
		tryGetGatewayHub()?.onWorkloadStatus((nodeId, status) => {
			onNodeStatus(rt, nodeId, status).catch((err: unknown) =>
				log.error({ err, nodeId }, "autoscale could not read a workload status"),
			);
		}) ?? (() => undefined);
	loop.start();
	return {
		stop: async () => {
			off();
			await loop.stop();
		},
	};
}
