import { ArrowLineDown } from "@phosphor-icons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AnsiSpan, parseAnsi } from "@/lib/ansi";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { type HighlightRange, segmentSpans } from "@/ui/log-viewer-model";
import { Skeleton } from "@/ui/skeleton";
import { formatEventTime, type Highlights, type LogEvent } from "./log-events";
import type { LogLevel } from "./log-level";

const ESTIMATED_ROW = 28;
const BOTTOM_EPSILON = 4;
const NO_RANGES: readonly HighlightRange[] = [];

const BAR: Record<LogLevel, string> = {
	info: "border-l-info",
	warning: "border-l-warn",
	error: "border-l-danger",
	debug: "border-l-faint",
};
const TINT: Record<LogLevel, string> = {
	info: "",
	warning: "bg-warn/[0.06]",
	error: "bg-danger/[0.07]",
	debug: "",
};
const TONE = { info: "info", warning: "warn", error: "danger", debug: "neutral" } as const;

function spanStyle(span: AnsiSpan) {
	return span.fg === undefined && span.bg === undefined
		? undefined
		: { color: span.fg, backgroundColor: span.bg };
}

/** The message as text nodes only: colour from ANSI codes, marks where the search matched. Never markup. */
function Message({ text, ranges }: { text: string; ranges: readonly HighlightRange[] }) {
	const segments = useMemo(() => segmentSpans(parseAnsi(text), ranges), [text, ranges]);
	return segments.map((seg) => {
		const className = cn(
			seg.span.bold && "font-semibold",
			seg.span.dim && "opacity-60",
			seg.span.italic && "italic",
			seg.span.underline && "underline",
		);
		const style = spanStyle(seg.span);
		return seg.matchIndex === undefined ? (
			<span key={seg.offset} className={className} style={style}>
				{seg.text}
			</span>
		) : (
			<mark key={seg.offset} className="rounded-xs bg-accent/35 text-inherit">
				<span className={className} style={style}>
					{seg.text}
				</span>
			</mark>
		);
	});
}

const Row = memo(function Row({
	event,
	raw,
	ranges,
}: {
	event: LogEvent;
	raw: boolean;
	ranges: readonly HighlightRange[];
}) {
	if (raw) {
		return (
			<div
				className={cn(
					"px-3 py-0.5 font-mono text-[12.5px] leading-5 break-words whitespace-pre-wrap",
					event.stream === "stderr" ? "text-danger" : "text-fg",
				)}
			>
				<Message text={event.text} ranges={ranges} />
			</div>
		);
	}
	return (
		<div
			className={cn(
				"flex flex-wrap items-start gap-x-3 gap-y-0.5 border-l-[3px] py-1 pr-3 pl-2.5 hover:bg-white/[0.025]",
				BAR[event.level],
				TINT[event.level],
			)}
		>
			<time
				dateTime={new Date(event.time).toISOString()}
				className="num shrink-0 pt-px text-[11.5px] leading-5 whitespace-nowrap text-muted"
			>
				{formatEventTime(event.time)}
			</time>
			<Badge tone={TONE[event.level]} size="sm" className="mt-0.5 shrink-0">
				{event.level}
			</Badge>
			<div className="min-w-0 flex-1 basis-60 font-mono text-[12.5px] leading-5 break-words whitespace-pre-wrap text-fg">
				<Message text={event.text} ranges={ranges} />
			</div>
		</div>
	);
});

/**
 * The rows of the log viewer, windowed so that only what is on screen is in the page: five thousand events cost
 * as much as fifty. Rows wrap and are measured, the list follows the end while it is at the bottom, and a chip
 * brings you back after you scroll away.
 */
export function LogEventList({
	events,
	raw,
	highlights,
	following,
	onFollowingChange,
	loading,
	emptyLabel,
	label,
}: {
	events: readonly LogEvent[];
	raw: boolean;
	highlights: Highlights;
	following: boolean;
	onFollowingChange: (following: boolean) => void;
	loading: boolean;
	emptyLabel: string;
	label: string;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const lastScrollTop = useRef(0);
	const [seenCount, setSeenCount] = useState(events.length);
	// Stable callbacks: a new function every render would make the virtualizer rebuild all its measurements.
	const eventsRef = useRef(events);
	eventsRef.current = events;
	const getItemKey = useCallback((index: number) => eventsRef.current[index]?.id ?? index, []);
	const getScrollElement = useCallback(() => scrollRef.current, []);
	const estimateSize = useCallback(() => ESTIMATED_ROW, []);
	const virtualizer = useVirtualizer({
		count: events.length,
		getScrollElement,
		estimateSize,
		getItemKey,
		overscan: 20,
	});

	useEffect(() => {
		if (following || events.length < seenCount) setSeenCount(events.length);
	}, [following, events.length, seenCount]);

	useLayoutEffect(() => {
		if (!following || events.length === 0) return;
		virtualizer.scrollToIndex(events.length - 1, { align: "end" });
	}, [following, events.length, virtualizer]);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el === null) return;
		const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (el.scrollTop < lastScrollTop.current - 1 && distance > BOTTOM_EPSILON) {
			onFollowingChange(false);
		}
		lastScrollTop.current = el.scrollTop;
	}, [onFollowingChange]);

	const onWheel = useCallback(
		(event: { deltaY: number }) => {
			const el = scrollRef.current;
			if (event.deltaY < 0 && el !== null && el.scrollHeight > el.clientHeight) {
				onFollowingChange(false);
			}
		},
		[onFollowingChange],
	);

	const unseen = following ? 0 : Math.max(0, events.length - seenCount);

	return (
		<div className="relative min-h-0 flex-1">
			<div
				ref={scrollRef}
				role="log"
				aria-live="off"
				aria-label={label}
				aria-busy={loading || undefined}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log needs keyboard focus
				tabIndex={0}
				onScroll={onScroll}
				onWheel={onWheel}
				className="focus-ring h-full min-h-0 overflow-auto overscroll-contain outline-offset-[-2px]"
			>
				{events.length === 0 ? (
					loading ? (
						<div role="status" aria-label="Loading logs" className="flex flex-col gap-2 p-3">
							{[62, 38, 74, 51, 29, 68].map((w) => (
								<div key={w} style={{ width: `${w}%` }}>
									<Skeleton className="h-3 rounded-sm" />
								</div>
							))}
						</div>
					) : (
						<p className="px-6 py-16 text-center text-[13px] text-muted">{emptyLabel}</p>
					)
				) : (
					<div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
						{virtualizer.getVirtualItems().map((item) => {
							const event = events[item.index];
							if (event === undefined) return null;
							return (
								<div
									key={item.key}
									data-index={item.index}
									ref={virtualizer.measureElement}
									className="absolute top-0 left-0 w-full"
									style={{ transform: `translateY(${item.start}px)` }}
								>
									<Row
										event={event}
										raw={raw}
										ranges={highlights.byIndex.get(item.index) ?? NO_RANGES}
									/>
								</div>
							);
						})}
					</div>
				)}
			</div>
			{!following && events.length > 0 ? (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => onFollowingChange(true)}
					className="absolute right-4 bottom-4 z-10 animate-fade-in rounded-full border-accent-line bg-surface-2 pr-3 pl-2.5 shadow-pop motion-reduce:animate-none"
				>
					<ArrowLineDown aria-hidden className="size-3.5 text-accent" />
					Jump to latest
					{unseen > 0 ? (
						<span className="num text-[11px] text-accent">{unseen.toLocaleString("en-US")}</span>
					) : null}
				</Button>
			) : null}
		</div>
	);
}
