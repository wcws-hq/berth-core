import { useCallback, useState } from "react";

const VIEW_KEY = "berth.services.view";

export type ServicesView = "list" | "grid";

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

/** The browser's storage, or null where it is blocked (some private modes throw on access). */
function browserStorage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/** How the viewer likes the services of an environment laid out. A view setting only: nothing else depends on it. */
export function readServicesView(storage: Reader | null = browserStorage()): ServicesView {
	try {
		return storage?.getItem(VIEW_KEY) === "grid" ? "grid" : "list";
	} catch {
		return "list";
	}
}

export function writeServicesView(
	view: ServicesView,
	storage: Writer | null = browserStorage(),
): void {
	try {
		storage?.setItem(VIEW_KEY, view);
	} catch {
		// Storage is full or blocked: the choice then lasts until the page closes.
	}
}

/** The list or grid choice, remembered across visits. */
export function useServicesView(): [ServicesView, (next: ServicesView) => void] {
	const [view, setView] = useState(() => readServicesView());
	const choose = useCallback((next: ServicesView) => {
		setView(next);
		writeServicesView(next);
	}, []);
	return [view, choose];
}
