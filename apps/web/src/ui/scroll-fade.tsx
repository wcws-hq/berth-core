import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

export interface ScrollMetrics {
	scrollLeft: number;
	clientWidth: number;
	scrollWidth: number;
}

export interface ScrollEdges {
	/** Content is hidden past the left edge. */
	start: boolean;
	/** Content is hidden past the right edge. */
	end: boolean;
}

/** Sub-pixel rounding in scroll metrics would otherwise leave a fade on a fully scrolled edge. */
const SLACK = 2;
/** How much of the neighbouring content stays visible when an element is scrolled into view. */
const REVEAL_PAD = 40;

export function scrollEdges({ scrollLeft, clientWidth, scrollWidth }: ScrollMetrics): ScrollEdges {
	return {
		start: scrollLeft > SLACK,
		end: scrollLeft + clientWidth < scrollWidth - SLACK,
	};
}

/**
 * Where to scroll so that `[left, right]` is fully visible with some padding, or null when it
 * already is.
 */
export function revealScrollLeft(
	{ scrollLeft, clientWidth }: Pick<ScrollMetrics, "scrollLeft" | "clientWidth">,
	left: number,
	right: number,
): number | null {
	if (left - REVEAL_PAD < scrollLeft) return Math.max(0, left - REVEAL_PAD);
	if (right + REVEAL_PAD > scrollLeft + clientWidth) return right + REVEAL_PAD - clientWidth;
	return null;
}

/**
 * A horizontally scrolling strip that fades out the edge that still has content beyond it. The fade
 * is a mask, so it needs no background colour and works on the pure black canvas.
 * `revealKey` changing scrolls the element matching `revealSelector` into view, so a selected tab
 * is never left off-screen.
 */
export function ScrollFadeX({
	children,
	className,
	revealSelector,
	revealKey,
}: {
	children: ReactNode;
	className?: string;
	revealSelector?: string;
	revealKey?: unknown;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState<ScrollEdges>({ start: false, end: false });

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => {
			const next = scrollEdges(el);
			setEdges((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
		};
		measure();
		el.addEventListener("scroll", measure, { passive: true });
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(el);
		if (el.firstElementChild) observer?.observe(el.firstElementChild);
		return () => {
			el.removeEventListener("scroll", measure);
			observer?.disconnect();
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: revealKey is the trigger by design
	useEffect(() => {
		const el = ref.current;
		const target = revealSelector ? el?.querySelector<HTMLElement>(revealSelector) : null;
		if (!el || !target) return;
		const next = revealScrollLeft(el, target.offsetLeft, target.offsetLeft + target.offsetWidth);
		if (next !== null && next !== el.scrollLeft) el.scrollTo({ left: next });
	}, [revealSelector, revealKey]);

	return (
		<div
			ref={ref}
			data-fade-start={edges.start}
			data-fade-end={edges.end}
			className={cn("scroll-fade-x relative overflow-x-auto [scrollbar-width:none]", className)}
		>
			{children}
		</div>
	);
}
