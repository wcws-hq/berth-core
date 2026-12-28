import type { DeploymentStatus } from "@wcws/shared";
import type { StageKey } from "@/ui/deploy-timeline-model";

export type StepKey = "queued" | "building" | "starting" | "live";
type StepState = "done" | "current" | "pending" | "failed";

export interface ProgressStep {
	key: StepKey;
	label: string;
	state: StepState;
}

const ORDER: readonly StepKey[] = ["queued", "building", "starting", "live"];

/** The four steps a person follows. Several of the engine's stages share one step. */
const STEP_OF_STATUS: Record<DeploymentStatus, StepKey> = {
	queued: "queued",
	building: "building",
	pushing: "building",
	scanning: "building",
	deploying: "starting",
	healthcheck: "starting",
	succeeded: "live",
	failed: "building",
	cancelled: "building",
	rolled_back: "starting",
};

const STEP_OF_STAGE: Record<StageKey, StepKey> = {
	queued: "queued",
	build: "building",
	push: "building",
	scan: "building",
	deploy: "starting",
	healthcheck: "starting",
};

const FINISHED_BAD: readonly DeploymentStatus[] = ["failed", "cancelled", "rolled_back"];

export const isFailedStatus = (status: DeploymentStatus): boolean => FINISHED_BAD.includes(status);

/** The step a failed run stopped at: the stage it was in when known, else the step its status implies. */
export function failedStep(status: DeploymentStatus, failedAt?: StageKey): StepKey {
	return failedAt ? STEP_OF_STAGE[failedAt] : STEP_OF_STATUS[status];
}

/**
 * Queued, Building, Starting, Live for one deployment. An app that runs a ready-made image has nothing to
 * build, so its second step says Preparing.
 */
export function progressSteps(
	status: DeploymentStatus,
	opts: { image: boolean; failedAt?: StageKey },
): ProgressStep[] {
	const labels: Record<StepKey, string> = {
		queued: "Queued",
		building: opts.image ? "Preparing" : "Building",
		starting: "Starting",
		live: "Live",
	};
	const bad = isFailedStatus(status);
	const at = ORDER.indexOf(bad ? failedStep(status, opts.failedAt) : STEP_OF_STATUS[status]);
	return ORDER.map((key, i) => {
		let state: StepState = "pending";
		if (status === "succeeded") state = "done";
		else if (i < at) state = "done";
		else if (i === at) state = bad ? "failed" : "current";
		return { key, label: labels[key], state };
	});
}

export type FailureAction = "retry" | "app-settings" | "full-log" | "registries";

export interface FailureHelp {
	title: string;
	/** What happened, in plain words. */
	body: string;
	/** The one thing to do next. */
	next: string;
	actions: FailureAction[];
}

/**
 * A plain explanation of why a deployment did not go live and what to do about it. Matches on the step it
 * stopped at and on well known phrases of the error, and always ends with an action the person can take.
 */
export function explainFailure(input: {
	status: DeploymentStatus;
	error: string | null;
	step: StepKey;
	source: "git" | "image" | "upload";
	port: number | null;
}): FailureHelp {
	const { status, error, step, source, port } = input;
	const message = error ?? "";
	if (status === "cancelled") {
		return {
			title: "The deployment was cancelled",
			body: "Someone stopped it before it finished, so nothing new is running.",
			next: "Deploy again when you are ready.",
			actions: ["retry", "full-log"],
		};
	}
	if (status === "rolled_back") {
		return {
			title: "The new version did not start properly",
			body: "It failed its health check, so Berth went back to the version that was running before.",
			next: "Read the log to see why, fix it, then deploy again.",
			actions: ["full-log", "retry"],
		};
	}
	if (
		source === "image" &&
		/pull access denied|manifest unknown|not found|unauthorized|denied|no such image/i.test(message)
	) {
		return {
			title: "Berth could not download the image",
			body: "The image name or tag may be wrong, or the image is private and Berth is not signed in to its registry.",
			next: "Check the name and tag. For a private image, add the registry under Settings, then deploy again.",
			actions: ["app-settings", "registries", "retry"],
		};
	}
	if (step === "starting") {
		return {
			title: "The app started but did not answer",
			body: port
				? `Berth waited for it to respond on port ${port} and it never did. The usual cause is a port that does not match the one your app listens on.`
				: "Berth waited for it to respond and it never did. The usual cause is a port that does not match the one your app listens on.",
			next: "Open the app settings, set the port your app really uses, then deploy again.",
			actions: ["app-settings", "full-log", "retry"],
		};
	}
	if (step === "building" && source !== "image") {
		const missing =
			/dockerfile/i.test(message) && /(not found|no such file|cannot find|missing)/i.test(message);
		return {
			title: missing ? "Berth could not find a Dockerfile" : "The build stopped with an error",
			body: missing
				? "The build looked for a Dockerfile and found none at that path."
				: "The last lines of the log above show where it stopped. Missing files, a failed install step and a wrong build folder are the usual causes.",
			next: missing
				? "Open the app settings and choose automatic build or the right Dockerfile path, then deploy again."
				: "Fix the problem in your code or the build settings, then deploy again.",
			actions: ["full-log", "app-settings", "retry"],
		};
	}
	return {
		title: "The deployment did not finish",
		body: message !== "" ? message : "Berth stopped it without saying why.",
		next: "Read the log for details, then deploy again.",
		actions: ["full-log", "retry"],
	};
}

/** The address a person opens: the first domain of the app over HTTPS when it has one. */
export function siteUrl(
	domains: readonly { host: string; https: boolean; path: string }[],
): string | null {
	const first = domains[0];
	if (!first) return null;
	const path = first.path === "/" || first.path === "" ? "" : first.path;
	return `${first.https ? "https" : "http"}://${first.host}${path}`;
}
