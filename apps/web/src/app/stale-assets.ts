const RELOAD_KEY = "berth.staleAssetReloadAt";
/** A second failure inside this window is a real fault, not an old tab, so the page is left alone. */
const RELOAD_GUARD_MS = 30_000;

/** The wording browsers use when a page file named by an old build no longer exists on the server. */
const STALE_ASSET = [
	/failed to fetch dynamically imported module/i, // Chrome, Edge
	/error loading dynamically imported module/i, // Firefox
	/importing a module script failed/i, // Safari
	/failed to load module script/i,
	/unable to preload css/i,
];

/** Whether an error means this tab was opened on an older build and its page files are gone. */
export function isStaleAssetError(error: unknown): boolean {
	const message =
		error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	return message !== undefined && STALE_ASSET.some((re) => re.test(message));
}

type Store = Pick<Storage, "getItem" | "setItem">;

function browserSession(): Store | null {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
}

/**
 * Reload once to pick up the new build. Returns false, and does nothing, when a reload for this reason already
 * happened a moment ago (so a file that is really missing cannot cause a reload loop) or storage is unavailable.
 */
export function reloadForNewVersion(
	reload: () => void = () => window.location.reload(),
	now: number = Date.now(),
	store: Store | null = browserSession(),
): boolean {
	if (!store) return false;
	try {
		const last = Number(store.getItem(RELOAD_KEY));
		if (Number.isFinite(last) && last > 0 && now - last < RELOAD_GUARD_MS) return false;
		store.setItem(RELOAD_KEY, String(now));
	} catch {
		return false;
	}
	reload();
	return true;
}
