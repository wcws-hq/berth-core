import type { ImageUpdateView } from "@wcws/shared";

export type ImageUpdateKind = "service" | "database";

/** The note a deployment started from "Update now" carries in the revision history. */
export const UPDATE_NOTE = "Update to the newest image";

/** Whether a row or header should carry the "Update available" badge. */
export function hasImageUpdate(view: ImageUpdateView | null | undefined): boolean {
	return view?.state === "available";
}

/** One short sentence on what the tag kind means for the update that is waiting. */
function tagExplanation(tag: ImageUpdateView["tag"]): string {
	return tag === "moving"
		? "This tag follows new releases, so the update may bring a newer version."
		: "This tag names an exact version. The publisher rebuilt it, for example to patch the base system, so the version stays the same.";
}

/** The plain text under the headline. An available update explains its tag; every other state says what happened. */
export function imageUpdateText(view: ImageUpdateView): string {
	switch (view.state) {
		case "available":
			return tagExplanation(view.tag);
		case "current":
			return "Up to date. The registry serves the same image for this tag.";
		case "unchecked":
			return "Not checked yet.";
		case "too_old":
			return "This server's agent is too old to check for image updates. Update the agent first.";
		case "unknown":
			return view.message ?? "Checked, but the image could not be compared with the registry.";
		case "failed":
			return view.message ?? "The last check failed.";
		case "unsupported":
			return view.message ?? "This image cannot be checked for updates.";
	}
}

/** The headline of the panel: what is known about the image right now. */
export function imageUpdateHeadline(view: ImageUpdateView): string {
	return view.state === "available" ? "Update available" : "Image updates";
}

/** Update now needs an available update and the permission to deploy. */
export function canUpdateNow(view: ImageUpdateView, mayDeploy: boolean): boolean {
	return view.state === "available" && mayDeploy;
}

/** The title and body of the confirmation. A database restarts and must not be taken by surprise. */
export function updateConfirmCopy(
	kind: ImageUpdateKind,
	name: string,
	image: string,
): { title: string; description: string } {
	if (kind === "service") {
		return {
			title: `Update ${name}?`,
			description: `Redeploy ${name} with the newest image? The service is redeployed with the image the registry serves now for ${image}.`,
		};
	}
	return {
		title: `Update ${name}?`,
		description: `${name} restarts with the newest image and is briefly unavailable while it does. This only updates within the same tag (${image}). It does not move to a new major version. Have a recent backup before you continue.`,
	};
}
