import { useSyncExternalStore } from "react";

/**
 * Whether a CSS media query matches right now, and again whenever it changes. The server snapshot is
 * `fallback`, so a first paint without a window picks the layout the caller prefers.
 */
export function useMediaQuery(query: string, fallback = true): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const list = window.matchMedia(query);
			list.addEventListener("change", onChange);
			return () => list.removeEventListener("change", onChange);
		},
		() => window.matchMedia(query).matches,
		() => fallback,
	);
}
