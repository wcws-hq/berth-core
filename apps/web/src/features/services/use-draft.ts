import type { ServiceSpec } from "@wcws/shared";
import { useMemo, useState } from "react";
import { formSignature, type SpecForm, specToForm } from "./spec-form";

interface DraftState {
	/** Identifies the server revision the draft was based on. */
	key: string;
	baseline: SpecForm;
	form: SpecForm;
}

export interface ServiceDraft {
	form: SpecForm;
	baseline: SpecForm;
	dirty: boolean;
	setForm: (next: SpecForm) => void;
	/** Change the form from its latest value, for callers that await something before they write back. */
	updateForm: (change: (current: SpecForm) => SpecForm) => void;
	/** Throw the edits away and show the saved spec again. */
	discard: () => void;
	/** Treat the current edits as saved (after a successful update). */
	commit: () => void;
	/** Replace the draft with another spec (restoring an old revision); the saved baseline is unchanged. */
	load: (spec: ServiceSpec) => void;
}

/**
 * One editable copy of a service's spec shared by every tab of the service page, so the
 * Configuration, Environment and Domains tabs edit the same draft and one save bar covers them all.
 * The draft adopts the server spec when it first loads and whenever a new revision arrives while
 * nothing is being edited (after a save, or a change made elsewhere).
 */
export function useServiceDraft(
	service: { currentRevisionId: string | null; spec: ServiceSpec } | undefined,
): ServiceDraft | null {
	const [draft, setDraft] = useState<DraftState | null>(null);
	const dirty = useMemo(
		() => (draft ? formSignature(draft.form) !== formSignature(draft.baseline) : false),
		[draft],
	);

	if (service) {
		const key = service.currentRevisionId ?? "none";
		if (draft === null || (draft.key !== key && !dirty)) {
			const form = specToForm(service.spec);
			setDraft({ key, baseline: form, form });
		}
	}
	if (!draft) return null;

	const edit = (change: (d: DraftState) => DraftState) =>
		setDraft((current) => (current ? change(current) : current));

	return {
		form: draft.form,
		baseline: draft.baseline,
		dirty,
		setForm: (form) => edit((d) => ({ ...d, form })),
		updateForm: (change) => edit((d) => ({ ...d, form: change(d.form) })),
		discard: () => edit((d) => ({ ...d, form: d.baseline })),
		commit: () => edit((d) => ({ ...d, baseline: d.form })),
		load: (spec) => edit((d) => ({ ...d, form: specToForm(spec) })),
	};
}
