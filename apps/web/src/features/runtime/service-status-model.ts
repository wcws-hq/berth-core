import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { isActiveStatus, STATUS_META } from "@/features/deployments/deployment-model";
import type { StatusTone } from "@/ui/status-dot";

export type ServiceStatus = inferRouterOutputs<AppRouter>["service"]["status"];

export interface LiveState {
	label: string;
	detail: string | null;
	tone: StatusTone;
	live: boolean;
}

/**
 * One headline for the service header: what is happening now (a deployment in flight), else what the
 * node reports, else why nothing is reported.
 */
export function liveState(status: ServiceStatus): LiveState {
	const latest = status.latestDeployment;
	if (latest && isActiveStatus(latest.status)) {
		return {
			label: latest.status === "queued" ? "Queued" : STATUS_META[latest.status].label,
			detail: "A deployment is in progress",
			tone: "accent",
			live: true,
		};
	}
	if (status.desiredState === "stopped") {
		return {
			label: "Stopped",
			detail: "Start it to run the last deployed revision",
			tone: "muted",
			live: false,
		};
	}
	if (!status.activeRevision && !latest) {
		return {
			label: "Not deployed",
			detail: "Deploy to run this service",
			tone: "muted",
			live: false,
		};
	}
	const runtime = status.runtime;
	if (!runtime) {
		if (status.node && !status.node.online) {
			return {
				label: "Node offline",
				detail: `${status.node.name} is not connected`,
				tone: "danger",
				live: false,
			};
		}
		return { label: "No status yet", detail: status.runtimeNote, tone: "muted", live: false };
	}
	const ready = `${runtime.readyReplicas}/${runtime.desiredReplicas} ready`;
	switch (runtime.phase) {
		case "running":
			return runtime.readyReplicas < runtime.desiredReplicas
				? { label: "Degraded", detail: ready, tone: "warn", live: false }
				: { label: "Running", detail: ready, tone: "success", live: false };
		case "degraded":
			return { label: "Degraded", detail: runtime.message ?? ready, tone: "warn", live: false };
		case "failed":
			return { label: "Failed", detail: runtime.message, tone: "danger", live: false };
		case "stopped":
			return { label: "Stopped", detail: runtime.message, tone: "muted", live: false };
		case "pulling":
			return { label: "Pulling image", detail: runtime.message, tone: "accent", live: true };
		case "starting":
			return { label: "Starting", detail: runtime.message, tone: "accent", live: true };
		case "pending":
			return { label: "Pending", detail: runtime.message, tone: "accent", live: true };
	}
}

export interface ActionAvailability {
	deploy: { label: "Deploy" | "Redeploy"; disabled: boolean };
	restart: boolean;
	stop: boolean;
	start: boolean;
	rollback: boolean;
}

/** Which header actions make sense now. Permissions are applied separately by the caller. */
export function actionAvailability(status: ServiceStatus | undefined): ActionAvailability {
	const busy = status?.latestDeployment ? isActiveStatus(status.latestDeployment.status) : false;
	const deployed = status?.activeRevision != null;
	const stopped = status?.desiredState === "stopped";
	return {
		deploy: { label: deployed ? "Redeploy" : "Deploy", disabled: busy },
		restart: deployed && !stopped && !busy,
		stop: deployed && !stopped && !busy,
		start: deployed && stopped && !busy,
		rollback: deployed && !busy,
	};
}

interface ActionState {
	disabled: boolean;
	/** Why the action is disabled; null when it is enabled. */
	reason: string | null;
}

export interface ActionStates {
	deploy: ActionState;
	rebuild: ActionState;
	reload: ActionState;
	stop: ActionState;
	start: ActionState;
	terminal: ActionState;
	/** Start replaces Stop while the service is stopped. */
	showStart: boolean;
}

const ENABLED: ActionState = { disabled: false, reason: null };
const off = (reason: string): ActionState => ({ disabled: true, reason });

/**
 * Every header action with the reason it is unavailable, so a disabled button can say why instead of vanishing.
 * The first reason that applies wins: permission, then a deployment in flight, then the service state.
 */
export function actionStates(
	status: ServiceStatus | undefined,
	ctx: {
		canDeploy: boolean;
		canTerminal: boolean;
		sourceType: "image" | "git" | "upload";
	},
): ActionStates {
	const busy = status?.latestDeployment ? isActiveStatus(status.latestDeployment.status) : false;
	const deployed = status?.activeRevision != null;
	const stopped = status?.desiredState === "stopped";
	const permission = ctx.canDeploy ? null : "You need the service:deploy permission.";
	const inFlight = busy ? "A deployment is in progress." : null;
	const gate = (own: string | null): ActionState => {
		const reason = permission ?? inFlight ?? own;
		return reason ? off(reason) : ENABLED;
	};
	const running = deployed && !stopped;
	return {
		deploy: gate(null),
		rebuild: gate(
			ctx.sourceType === "image" ? "An image service has nothing to build. Use Deploy." : null,
		),
		reload: gate(
			!deployed ? "Deploy the service first." : stopped ? "The service is stopped." : null,
		),
		stop: gate(!deployed ? "Deploy the service first." : null),
		start: gate(!deployed ? "Deploy the service first." : null),
		terminal: !ctx.canTerminal
			? off("You need the terminal:exec permission.")
			: running
				? ENABLED
				: off(stopped ? "The service is stopped." : "The service is not running yet."),
		showStart: stopped,
	};
}
