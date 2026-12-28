import { useEffect, useState } from "react";

/**
 * Which heading the reader is on. The first heading inside the reading band wins; when none is in
 * the band, the last one already scrolled past; before the first heading, the first.
 */
export function pickActive(
	ids: readonly string[],
	inBand: ReadonlySet<string>,
	scrolledPast: ReadonlySet<string>,
): string | undefined {
	const visible = ids.find((id) => inBand.has(id));
	if (visible !== undefined) return visible;
	const past = ids.filter((id) => scrolledPast.has(id));
	return past[past.length - 1] ?? ids[0];
}

/** Distance from the top of the viewport at which a heading counts as reached (below the sticky top bar). */
const BAND_TOP = 88;

/** Tracks the active heading of the page with IntersectionObserver, never a scroll listener. */
export function useScrollSpy(ids: readonly string[]): string | undefined {
	const [active, setActive] = useState<string | undefined>(ids[0]);

	useEffect(() => {
		setActive(ids[0]);
		const elements = ids.flatMap((id) => {
			const el = document.getElementById(id);
			return el ? [{ id, el }] : [];
		});
		if (elements.length === 0) return;
		const inBand = new Set<string>();
		const update = () => {
			const past = new Set(
				elements.filter(({ el }) => el.getBoundingClientRect().top <= BAND_TOP).map((e) => e.id),
			);
			setActive(pickActive(ids, inBand, past));
		};
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const id = entry.target.id;
					if (entry.isIntersecting) inBand.add(id);
					else inBand.delete(id);
				}
				update();
			},
			{ rootMargin: `-${BAND_TOP}px 0px -65% 0px` },
		);
		for (const { el } of elements) observer.observe(el);
		// A jump (End key, dragging the scrollbar) can skip the band without any intersection change;
		// `scrollend` fires once when scrolling stops, so the outline still catches up.
		window.addEventListener("scrollend", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("scrollend", update);
		};
	}, [ids]);

	return active;
}
