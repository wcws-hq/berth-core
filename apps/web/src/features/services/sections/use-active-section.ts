import { useEffect, useState } from "react";

/** The first section, in page order, that currently sits in the reading band. */
export function pickActiveSection<T extends string>(
	order: readonly T[],
	visible: ReadonlySet<T>,
): T | null {
	return order.find((id) => visible.has(id)) ?? null;
}

/** Below the sticky chrome, down to 40% of the viewport: where the eye is while scrolling. */
const READING_BAND = "-96px 0px -60% 0px";

/**
 * Which of the panels (found by DOM id) the reader is on. `order` and `domId` must be stable so
 * the observer is created once per mount. Without IntersectionObserver the first panel stays active.
 */
export function useActiveSection<T extends string>(order: readonly T[], domId: (id: T) => string) {
	const [active, setActive] = useState<T | null>(order[0] ?? null);

	useEffect(() => {
		if (typeof IntersectionObserver === "undefined") return;
		const visible = new Set<T>();
		const byElement = new Map<Element, T>();
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const id = byElement.get(entry.target);
					if (id === undefined) continue;
					if (entry.isIntersecting) visible.add(id);
					else visible.delete(id);
				}
				const next = pickActiveSection(order, visible);
				if (next !== null) setActive(next);
			},
			{ rootMargin: READING_BAND },
		);
		for (const id of order) {
			const el = document.getElementById(domId(id));
			if (!el) continue;
			byElement.set(el, id);
			observer.observe(el);
		}
		return () => observer.disconnect();
	}, [order, domId]);

	return [active, setActive] as const;
}
