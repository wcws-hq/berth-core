import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { AgentFollower } from "./auto-agents";
import { UpdateChecker, type UpdateCheckerOptions } from "./checker";
import { updatesRouter } from "./router";

export const module = defineModule({ name: "updates", router: updatesRouter });

/**
 * Start the daily update check. Call once at startup; `await checker.stop()` on shutdown. A failed check is logged
 * and shown on the Updates page; it never stops the control plane.
 */
export function startUpdateChecker(
	deps: Pick<Deps, "db" | "config">,
	options: Partial<UpdateCheckerOptions> = {},
): UpdateChecker {
	const checker = new UpdateChecker(deps, options);
	checker.start();
	return checker;
}

/** Start keeping the servers on the agent of the release the control plane runs. `await follower.stop()` on shutdown. */
export function startAgentFollower(deps: Pick<Deps, "db" | "config">): AgentFollower {
	const follower = new AgentFollower(deps);
	follower.start();
	return follower;
}
