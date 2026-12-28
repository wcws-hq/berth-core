import type { DatabaseEngine } from "@wcws/shared";
import type { SpecForm } from "@/features/services/spec-form";
import type { GuidedDraft } from "./guided-model";

/**
 * Short-lived memory shared by the pages of the guided flow. It lives in the page's JavaScript only: never in
 * the URL, local or session storage or the history state, because the draft can hold secret values that were
 * typed but not stored yet. A reload forgets it, which is the point.
 */

/** What the full editor receives when "Advanced settings" is opened. */
export interface Handoff {
	projectId: string;
	environmentId: string;
	form: SpecForm;
	name: string;
	/** A database the full editor creates together with the service, before the service. */
	database: { engine: DatabaseEngine; name: string } | null;
}

let handoff: Handoff | null = null;

export function setHandoff(next: Handoff): void {
	handoff = next;
}

/** The hand-off for this exact project and environment, or null. Reading does not consume it. */
export function peekHandoff(projectId: string, environmentId: string): Handoff | null {
	return handoff && handoff.projectId === projectId && handoff.environmentId === environmentId
		? handoff
		: null;
}

export function clearHandoff(): void {
	handoff = null;
}

const drafts = new Map<string, GuidedDraft>();

/** Keeps the configure page's answers while the person visits the full editor and comes back. */
export function rememberDraft(key: string, draft: GuidedDraft): void {
	drafts.set(key, draft);
}

export function recallDraft(key: string): GuidedDraft | undefined {
	return drafts.get(key);
}

export function forgetDraft(key: string): void {
	drafts.delete(key);
}
