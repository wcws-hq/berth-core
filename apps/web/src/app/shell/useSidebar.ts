import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";

const KEY = "wcws.sidebar.collapsed";

function read(): boolean {
	try {
		return window.localStorage.getItem(KEY) === "1";
	} catch {
		return false;
	}
}

/**
 * Collapsed state persists per browser. The toggle runs inside a same-document view transition
 * when available, so the width change cross-fades on the compositor instead of animating layout.
 */
export function useSidebar() {
	const [collapsed, setCollapsed] = useState(read);

	const toggle = useCallback(() => {
		const apply = () =>
			setCollapsed((c) => {
				const next = !c;
				try {
					window.localStorage.setItem(KEY, next ? "1" : "0");
				} catch {
					// storage blocked: the preference just will not persist
				}
				return next;
			});
		const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		if (typeof document.startViewTransition === "function" && !reduce) {
			document.startViewTransition(() => flushSync(apply));
		} else {
			apply();
		}
	}, []);

	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
				e.preventDefault();
				toggle();
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [toggle]);

	return { collapsed, toggle };
}
