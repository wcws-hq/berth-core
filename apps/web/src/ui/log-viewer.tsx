import {
	ArrowLineDown,
	CaretDown,
	CaretUp,
	MagnifyingGlass,
	Terminal,
	TextAlignLeft,
	X,
} from "@phosphor-icons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
	type CSSProperties,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type AnsiSpan, parseAnsi } from "@/lib/ansi";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import {
	findMatches,
	formatLogTimestamp,
	type HighlightRange,
	type LogLine,
	type LogMatch,
	segmentSpans,
} from "./log-viewer-model";
import { Skeleton } from "./skeleton";

export type { LogLine } from "./log-viewer-model";

const NO_RANGES: readonly HighlightRange[] = [];
const ROW_HEIGHT = 20;
const BOTTOM_EPSILON = 4;

export interface LogViewerProps {
	lines: LogLine[];
	/** Autoscroll to the newest line. Controlled when provided. */
	following?: boolean;
	onFollowingChange?: (following: boolean) => void;
	showTimestamps?: boolean;
	/** Wrap long lines instead of scrolling horizontally. Controlled when provided. */
	wrap?: boolean;
	onWrapChange?: (wrap: boolean) => void;
	loading?: boolean;
	emptyLabel?: ReactNode;
	/** Accessible name of the log region. */
	label?: string;
	/** Fixed height; omit to fill the parent. */
	height?: number | string;
	className?: string;
}

/** Controlled when `value` is given, otherwise local state seeded with `initial`. */
function useControllable<T>(value: T | undefined, initial: T, onChange?: (next: T) => void) {
	const [inner, setInner] = useState(initial);
	const current = value ?? inner;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const isControlled = value !== undefined;
	const set = useCallback(
		(next: T) => {
			if (!isControlled) setInner(next);
			onChangeRef.current?.(next);
		},
		[isControlled],
	);
	return [current, set] as const;
}

function spanClass(span: AnsiSpan) {
	return cn(
		span.bold && "font-semibold",
		span.dim && "opacity-60",
		span.italic && "italic",
		span.underline && "underline",
	);
}

function spanStyle(span: AnsiSpan): CSSProperties | undefined {
	if (span.fg === undefined && span.bg === undefined) return undefined;
	return { color: span.fg, backgroundColor: span.bg };
}

interface LogRowProps {
	line: LogLine;
	number: number;
	gutterWidth: number;
	showTimestamps: boolean;
	wrap: boolean;
	/** matches on this line, in order */
	ranges: readonly HighlightRange[];
	activeMatch: number;
	revealMark: (el: HTMLElement | null) => void;
}

const LogRow = memo(function LogRow({
	line,
	number,
	gutterWidth,
	showTimestamps,
	wrap,
	ranges,
	activeMatch,
	revealMark,
}: LogRowProps) {
	const segments = useMemo(() => segmentSpans(parseAnsi(line.text), ranges), [line.text, ranges]);
	const stream = line.stream ?? "stdout";
	const ts = showTimestamps ? (formatLogTimestamp(line.ts) ?? "--:--:--.---") : null;

	return (
		<div
			className={cn(
				"flex w-full text-[12.5px] leading-5 hover:bg-white/[0.025]",
				!wrap && "w-max min-w-full",
				stream === "stderr" && "text-danger",
				stream === "system" && "italic text-faint",
				stream === "stdout" && "text-fg",
			)}
		>
			<span
				aria-hidden
				className={cn(
					"num sticky left-0 z-[1] shrink-0 select-none bg-bg pr-3 pl-3 text-right text-[11.5px] text-faint",
					stream === "stderr" && "text-danger/60",
				)}
				style={{ minWidth: `${gutterWidth + 3.5}ch` }}
			>
				{number}
			</span>
			<span
				className={cn(
					"min-w-0 flex-1 pr-4",
					wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
				)}
			>
				{ts !== null && <span className="num text-faint not-italic">{`${ts}  `}</span>}
				{segments.map((seg) => {
					const isMatch = seg.matchIndex !== undefined;
					const active = isMatch && seg.matchIndex === activeMatch;
					const content = (
						<span className={spanClass(seg.span)} style={spanStyle(seg.span)}>
							{seg.text}
						</span>
					);
					if (!isMatch) return <span key={seg.offset}>{content}</span>;
					return (
						<mark
							key={seg.offset}
							ref={active ? revealMark : undefined}
							data-match-active={active || undefined}
							className={cn(
								"rounded-xs text-inherit",
								active ? "bg-accent/40 outline outline-1 outline-accent/60" : "bg-accent-soft",
							)}
						>
							{content}
						</mark>
					);
				})}
			</span>
		</div>
	);
});

const SKELETON_WIDTHS = [62, 38, 74, 51, 29, 68, 44, 80, 35, 57, 71, 26, 48, 64];

function LogSkeleton() {
	return (
		<div role="status" aria-label="Loading logs" className="flex flex-col overflow-hidden py-1">
			{SKELETON_WIDTHS.map((w, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton rows have no identity
				<div key={`${w}-${i}`} className="flex h-5 shrink-0 items-center gap-3 pl-3">
					<span className="num w-6 shrink-0 text-right text-[11.5px] text-faint/50">{i + 1}</span>
					<div style={{ width: `${w}%` }}>
						<Skeleton className="h-2.5 rounded-sm" />
					</div>
				</div>
			))}
		</div>
	);
}

function LogEmpty({ children }: { children: ReactNode }) {
	return (
		<div className="flex h-full min-h-32 flex-col items-center justify-center gap-2 px-6 text-center">
			<span className="flex size-9 items-center justify-center rounded-md border border-line bg-surface-1 text-faint">
				<Terminal aria-hidden className="size-4" />
			</span>
			<p className="text-[13px] font-medium text-muted">{children}</p>
			<p className="max-w-xs text-xs text-faint">
				Lines appear here as the process writes to stdout or stderr.
			</p>
		</div>
	);
}

export function LogViewer({
	lines,
	following: followingProp,
	onFollowingChange,
	showTimestamps = true,
	wrap: wrapProp,
	onWrapChange,
	loading = false,
	emptyLabel = "No log output yet",
	label = "Log output",
	height,
	className,
}: LogViewerProps) {
	const [following, setFollowing] = useControllable(followingProp, true, onFollowingChange);
	const [wrap, setWrap] = useControllable(wrapProp, false, onWrapChange);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [seenCount, setSeenCount] = useState(lines.length);

	const scrollRef = useRef<HTMLDivElement>(null);
	const lastScrollTop = useRef(0);
	const pendingFirstJump = useRef(false);
	const revealPending = useRef(false);

	const virtualizer = useVirtualizer({
		count: lines.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => ROW_HEIGHT,
		getItemKey: (index) => lines[index]?.id ?? index,
		overscan: 24,
	});

	const matches = useMemo(() => findMatches(lines, query), [lines, query]);
	const activeIndex = matches.length === 0 ? 0 : Math.min(active, matches.length - 1);

	// matches are grouped by line in ascending order, so one pass gives per-line ranges
	const rangesByLine = useMemo(() => {
		const map = new Map<number, HighlightRange[]>();
		matches.forEach((m: LogMatch, matchIndex) => {
			const list = map.get(m.lineIndex);
			const range = { start: m.start, end: m.end, matchIndex };
			if (list) list.push(range);
			else map.set(m.lineIndex, [range]);
		});
		return map;
	}, [matches]);

	const revealMark = useCallback((el: HTMLElement | null) => {
		if (el === null || !revealPending.current) return;
		revealPending.current = false;
		el.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, []);

	const goToMatch = useCallback(
		(index: number) => {
			const match = matches[index];
			if (match === undefined) return;
			setActive(index);
			setFollowing(false);
			revealPending.current = true;
			virtualizer.scrollToIndex(match.lineIndex, { align: "center" });
		},
		[matches, setFollowing, virtualizer],
	);

	const step = useCallback(
		(direction: 1 | -1) => {
			if (matches.length === 0) return;
			goToMatch((activeIndex + direction + matches.length) % matches.length);
		},
		[matches.length, activeIndex, goToMatch],
	);

	// a new query jumps to its first match once matches for it have been computed
	useEffect(() => {
		if (!pendingFirstJump.current) return;
		pendingFirstJump.current = false;
		if (matches.length > 0) goToMatch(0);
	}, [matches, goToMatch]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: row heights change when `wrap` flips
	useEffect(() => {
		virtualizer.measure();
	}, [wrap, virtualizer]);

	useEffect(() => {
		if (following) setSeenCount(lines.length);
		else if (lines.length < seenCount) setSeenCount(lines.length);
	}, [following, lines.length, seenCount]);

	useLayoutEffect(() => {
		if (!following || lines.length === 0) return;
		virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
	}, [following, lines.length, virtualizer]);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el === null) return;
		const top = el.scrollTop;
		const distance = el.scrollHeight - top - el.clientHeight;
		if (top < lastScrollTop.current - 1 && distance > BOTTOM_EPSILON) setFollowing(false);
		lastScrollTop.current = top;
	}, [setFollowing]);

	const onWheel = useCallback(
		(event: { deltaY: number }) => {
			const el = scrollRef.current;
			// at rest in a non-scrollable view there is nothing to scroll away from
			if (event.deltaY < 0 && el !== null && el.scrollHeight > el.clientHeight) setFollowing(false);
		},
		[setFollowing],
	);

	const unseen = !following ? Math.max(0, lines.length - seenCount) : 0;
	const gutterWidth = Math.max(2, String(lines.length).length);
	const showSkeleton = loading && lines.length === 0;
	const showEmpty = !loading && lines.length === 0;
	const items = virtualizer.getVirtualItems();

	return (
		<div
			className={cn(
				"relative flex min-h-40 min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-bg",
				height === undefined && "h-full",
				className,
			)}
			style={height === undefined ? undefined : { height }}
		>
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-surface-1 px-2">
				<div className="group/search flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line-strong bg-bg px-2 transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-[3px] focus-within:ring-accent/20 sm:max-w-sm">
					<MagnifyingGlass aria-hidden className="size-3.5 shrink-0 text-faint" />
					<input
						type="search"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							setActive(0);
							pendingFirstJump.current = true;
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								step(e.shiftKey ? -1 : 1);
							} else if (e.key === "Escape" && query !== "") {
								e.preventDefault();
								e.stopPropagation();
								setQuery("");
								pendingFirstJump.current = false;
							}
						}}
						placeholder="Search logs"
						aria-label="Search logs"
						spellCheck={false}
						autoComplete="off"
						className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-fg outline-none placeholder:font-sans placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
					/>
					{query !== "" && (
						<>
							<span aria-live="polite" className="num shrink-0 text-[11px] text-muted">
								{matches.length === 0 ? "0 of 0" : `${activeIndex + 1} of ${matches.length}`}
							</span>
							<button
								type="button"
								aria-label="Clear search"
								onClick={() => {
									setQuery("");
									pendingFirstJump.current = false;
								}}
								className="focus-ring flex size-5 shrink-0 items-center justify-center rounded-sm text-faint transition-[transform,color] hover:text-fg active:scale-90"
							>
								<X aria-hidden className="size-3" />
							</button>
						</>
					)}
				</div>
				<div className="flex items-center">
					<Button
						variant="ghost"
						size="sm"
						className="size-7 px-0"
						aria-label="Previous match"
						title="Previous match (Shift+Enter)"
						disabled={matches.length === 0}
						onClick={() => step(-1)}
					>
						<CaretUp aria-hidden className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="sm"
						className="size-7 px-0"
						aria-label="Next match"
						title="Next match (Enter)"
						disabled={matches.length === 0}
						onClick={() => step(1)}
					>
						<CaretDown aria-hidden className="size-3.5" />
					</Button>
				</div>
				<span className="num ml-auto hidden shrink-0 text-[11px] text-faint md:inline">
					{lines.length.toLocaleString("en-US")} {lines.length === 1 ? "line" : "lines"}
				</span>
				<Button
					variant="ghost"
					size="sm"
					aria-pressed={wrap}
					title="Wrap long lines"
					className="aria-pressed:bg-accent-soft aria-pressed:text-accent"
					onClick={() => setWrap(!wrap)}
				>
					<TextAlignLeft aria-hidden className="size-3.5" />
					Wrap
				</Button>
				<Button
					variant="ghost"
					size="sm"
					aria-pressed={following}
					title="Follow new output"
					className="aria-pressed:bg-accent-soft aria-pressed:text-accent"
					onClick={() => setFollowing(!following)}
				>
					<ArrowLineDown aria-hidden className="size-3.5" />
					Follow
				</Button>
			</div>

			<div
				ref={scrollRef}
				role="log"
				aria-live="off"
				aria-label={label}
				aria-busy={loading || undefined}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable log needs keyboard focus
				tabIndex={0}
				onScroll={onScroll}
				onWheel={onWheel}
				className="focus-ring relative min-h-0 flex-1 overflow-auto overscroll-contain font-mono outline-offset-[-2px]"
			>
				{showSkeleton ? (
					<LogSkeleton />
				) : showEmpty ? (
					<LogEmpty>{emptyLabel}</LogEmpty>
				) : (
					<div className="relative w-full py-0" style={{ height: virtualizer.getTotalSize() }}>
						{items.map((item) => {
							const line = lines[item.index];
							if (line === undefined) return null;
							const ranges = rangesByLine.get(item.index);
							return (
								<div
									key={item.key}
									data-index={item.index}
									ref={wrap ? virtualizer.measureElement : undefined}
									className="absolute top-0 left-0 w-full"
									style={{
										transform: `translateY(${item.start}px)`,
										...(wrap ? { minHeight: ROW_HEIGHT } : { height: ROW_HEIGHT }),
									}}
								>
									<LogRow
										line={line}
										number={item.index + 1}
										gutterWidth={gutterWidth}
										showTimestamps={showTimestamps}
										wrap={wrap}
										ranges={ranges ?? NO_RANGES}
										activeMatch={ranges ? activeIndex : -1}
										revealMark={revealMark}
									/>
								</div>
							);
						})}
					</div>
				)}
			</div>

			{unseen > 0 && (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => setFollowing(true)}
					className="absolute right-4 bottom-4 z-10 animate-fade-in rounded-full border-accent-line bg-surface-2 pr-3 pl-2.5 shadow-pop"
				>
					<ArrowLineDown aria-hidden className="size-3.5 text-accent" />
					Jump to latest
					<span className="num text-[11px] text-accent">{unseen.toLocaleString("en-US")}</span>
				</Button>
			)}
		</div>
	);
}
