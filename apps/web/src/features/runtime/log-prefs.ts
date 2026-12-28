import { useCallback, useState } from "react";

const RAW_KEY = "berth.logs.raw";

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

/** Whether the viewer shows plain text without badges. A view setting only: nothing else depends on it. */
export function readRawPreference(storage: Reader | null = browserStorage()): boolean {
	try {
		return storage?.getItem(RAW_KEY) === "1";
	} catch {
		return false;
	}
}

export function writeRawPreference(raw: boolean, storage: Writer | null = browserStorage()): void {
	try {
		storage?.setItem(RAW_KEY, raw ? "1" : "0");
	} catch {
		// Storage is full or blocked: the choice then lasts until the page closes.
	}
}

/** The raw/native choice, remembered across visits. */
export function useRawLogs(): [boolean, (next: boolean) => void] {
	const [raw, setRaw] = useState(() => readRawPreference());
	const choose = useCallback((next: boolean) => {
		setRaw(next);
		writeRawPreference(next);
	}, []);
	return [raw, choose];
}
