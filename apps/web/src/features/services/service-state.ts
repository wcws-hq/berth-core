import type { DeploymentStatus } from "@wcws/shared";

type ServiceStateTone = "muted" | "success" | "warn" | "danger";

export type ServiceState = {
	label: string;
	tone: ServiceStateTone;
	/** True while a deployment is in flight, so the dot can pulse. */
	live: boolean;
	/** Plain explanation for the tooltip and screen readers. */
	title: string;
};

const IN_FLIGHT: readonly DeploymentStatus[] = [
	"queued",
	"building",
	"pushing",
	"scanning",
	"deploying",
	"healthcheck",
];

/**
 * What a service list row says. "Running" only appears when the latest deployment finished and the service is
 * meant to run; a service nobody has deployed yet says so instead of showing its desired state.
 */
export function serviceState(input: {
	lastDeployment: DeploymentStatus | null;
	desiredState: "running" | "stopped";
}): ServiceState {
	const { lastDeployment, desiredState } = input;
	if (lastDeployment === null) {
		return {
			label: "Not deployed",
			tone: "muted",
			live: false,
			title: "This service has never been deployed. Nothing is running yet.",
		};
	}
	if (IN_FLIGHT.includes(lastDeployment)) {
		return {
			label: "Deploying",
			tone: "warn",
			live: true,
			title: "A deployment is in progress.",
		};
	}
	if (lastDeployment === "failed") {
		return {
			label: "Deploy failed",
			tone: "danger",
			live: false,
			title: "The latest deployment failed. Open the service to read why.",
		};
	}
	if (desiredState === "stopped") {
		return { label: "Stopped", tone: "muted", live: false, title: "The service is stopped." };
	}
	return {
		label: lastDeployment === "succeeded" ? "Running" : "Rolled back",
		tone: lastDeployment === "succeeded" ? "success" : "warn",
		live: false,
		title:
			lastDeployment === "succeeded"
				? "The latest deployment succeeded."
				: "The latest deployment was cancelled or rolled back.",
	};
}
