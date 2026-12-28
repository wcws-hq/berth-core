import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";

type Updates = inferRouterOutputs<AppRouter>["updates"];
export type UpdateOverview = Updates["status"];

export type StepState = "done" | "active" | "pending";

/** The order the host updater works in; the page shows them as a checklist. */
const PROGRESS_STEPS = [
	{ id: "queued", label: "Waiting for the host updater" },
	{ id: "checking", label: "Checking the release" },
	{ id: "downloading", label: "Downloading" },
	{ id: "verifying", label: "Verifying signature and digests" },
	{ id: "backing_up", label: "Backing up the database" },
	{ id: "loading", label: "Loading images" },
	{ id: "restarting", label: "Restarting" },
	{ id: "migrating", label: "Migrating the database" },
	{ id: "healthy", label: "Healthy" },
] as const;

export function progressSteps(state: string): { id: string; label: string; state: StepState }[] {
	const at = PROGRESS_STEPS.findIndex((s) => s.id === state);
	return PROGRESS_STEPS.map((s, i) => ({
		...s,
		state:
			at < 0 ? "pending" : i < at || state === "healthy" ? "done" : i === at ? "active" : "pending",
	}));
}

export type Banner = {
	tone: "success" | "warn" | "danger" | "info" | "neutral";
	label: string;
	text: string;
};

/** The one-line state of the page: up to date, available, required, blocked, or why nothing is known. */
export function releaseBanner(o: UpdateOverview): Banner {
	if (o.pinnedKeys === 0) {
		return {
			tone: "danger",
			label: "No release key",
			text: "This build pins no release public key, so every update is refused (docs/RELEASING.md).",
		};
	}
	if (!o.settings.manifestUrl) {
		return {
			tone: "neutral",
			label: "Not configured",
			text: "Enter the URL of your release manifest below.",
		};
	}
	if (!o.release) {
		return o.check.error
			? { tone: "danger", label: "Check failed", text: o.check.error }
			: {
					tone: "neutral",
					label: "Not checked yet",
					text: "Press Check now to look for a release.",
				};
	}
	const a = o.release.assessment;
	if (a.state === "up-to-date") {
		return {
			tone: "success",
			label: "Up to date",
			text: `Version ${o.currentVersion} is the latest published release.`,
		};
	}
	if (a.state === "blocked") {
		return {
			tone: "warn",
			label: "Blocked",
			text: a.reason ?? "This release cannot be installed directly.",
		};
	}
	return {
		tone: a.state === "required" ? "danger" : "info",
		label: a.state === "required" ? "Update required" : "Update available",
		text: `Version ${o.release.version} is available (you run ${o.currentVersion}).`,
	};
}

/** Whether the Update now button works, and why not. */
export function applyState(
	o: UpdateOverview,
	isOwner: boolean,
): { allowed: boolean; reason: string | null } {
	if (!isOwner) return { allowed: false, reason: "Only owners can install updates." };
	if (!o.hostUpdater.ready) {
		return {
			allowed: false,
			reason: "The host updater is not installed. Run install.sh again as root, or use upgrade.sh.",
		};
	}
	if (o.progress?.active) return { allowed: false, reason: "An update is already in progress." };
	const state = o.release?.assessment.state;
	if (state !== "available" && state !== "required") {
		return {
			allowed: false,
			reason:
				state === "blocked" ? (o.release?.assessment.reason ?? null) : "No newer verified release.",
		};
	}
	return { allowed: true, reason: null };
}

export function confirmText(o: UpdateOverview): string {
	const rollback = o.rollbackVersion
		? `If the new version does not become healthy, the host puts ${o.rollbackVersion} back automatically.`
		: "If the new version does not become healthy, the host puts the previous version back automatically.";
	return `The control plane restarts, so the UI and the API are unavailable for a short time (usually under a minute). A database backup is taken first. ${rollback}`;
}

export const AGENT_STATE: Record<
	string,
	{ label: string; tone: "success" | "warn" | "info" | "neutral" }
> = {
	current: { label: "Agent up to date", tone: "success" },
	available: { label: "Agent update available", tone: "info" },
	updating: { label: "Agent updating", tone: "info" },
	failed: { label: "Agent update failed", tone: "warn" },
	waiting: { label: "Agent update waiting (offline)", tone: "warn" },
	unsupported: { label: "Agent cannot self-update", tone: "neutral" },
	manual: { label: "Update the cluster image", tone: "neutral" },
	unknown: { label: "Agent version unknown", tone: "neutral" },
};
