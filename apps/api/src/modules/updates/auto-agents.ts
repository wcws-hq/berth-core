import { getLogger } from "@wcws/logger";
import { tryGetGatewayHub } from "../gateway/hub";
import { autoUpdateAgents } from "./agents";
import type { UpdateDeps } from "./service";

const log = getLogger("updates.agents");

/** How often to look for a server that is behind. One server is moved per look. */
const LOOK_EVERY_MS = 60_000;
/** First look after start: the servers need a moment to connect again after the control plane restarted. */
const FIRST_LOOK_MS = 120_000;

/**
 * Keeps the servers on the agent of the release the control plane runs (Settings > Updates, "Update servers
 * automatically"). The rules are in `autoUpdateAgents`; this only decides when to look.
 */
export class AgentFollower {
	private timer: NodeJS.Timeout | undefined;
	private first: NodeJS.Timeout | undefined;
	private looking: Promise<void> | null = null;

	constructor(private readonly deps: UpdateDeps) {}

	start(): void {
		if (this.timer) return;
		this.first = setTimeout(() => this.look(), FIRST_LOOK_MS);
		this.timer = setInterval(() => this.look(), LOOK_EVERY_MS);
		this.first.unref();
		this.timer.unref();
	}

	async stop(): Promise<void> {
		clearTimeout(this.first);
		clearInterval(this.timer);
		this.timer = undefined;
		await this.looking;
	}

	/** A look that is still running (a server downloading its package) is not started a second time. */
	private look(): void {
		const hub = tryGetGatewayHub();
		if (this.looking || !hub) return;
		this.looking = autoUpdateAgents(this.deps, hub)
			.then((outcome) => {
				if (outcome === "sent" || outcome === "stopped") log.info({ outcome }, "servers follow");
			})
			.catch((err: unknown) => log.error({ err }, "looking for servers to update failed"))
			.finally(() => {
				this.looking = null;
			});
	}
}
