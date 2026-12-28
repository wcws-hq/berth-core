import { motion, useReducedMotion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { StatusDot, type StatusTone } from "./status-dot";

interface ActivityItem {
	id: string;
	title: ReactNode;
	detail?: ReactNode;
	time: string;
	tone: StatusTone;
	live?: boolean;
}

export interface ActivityFeedProps {
	items: readonly ActivityItem[];
	maxHeight?: number;
	onSelect?: (item: ActivityItem) => void;
}

function updateFade(node: HTMLDivElement) {
	const top = Math.min(node.scrollTop, 32);
	const bottom = Math.min(node.scrollHeight - node.clientHeight - node.scrollTop, 32);
	node.style.maskImage = `linear-gradient(transparent, black ${top}px, black calc(100% - ${bottom}px), transparent)`;
}

export function ActivityFeed({ items, maxHeight = 320, onSelect }: ActivityFeedProps) {
	const feed = useRef<HTMLDivElement>(null);
	const reduced = useReducedMotion();
	const [active, setActive] = useState<string>();
	const current = items.find((item) => item.id === active) ?? items[0];
	useEffect(() => {
		const node = feed.current;
		if (!node) return;
		const observer = new ResizeObserver(() => updateFade(node));
		observer.observe(node);
		if (node.firstElementChild) observer.observe(node.firstElementChild);
		updateFade(node);
		return () => observer.disconnect();
	}, []);

	function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
		const last = items.length - 1;
		let next: number;
		switch (event.key) {
			case "ArrowDown":
				next = Math.min(index + 1, last);
				break;
			case "ArrowUp":
				next = Math.max(index - 1, 0);
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = last;
				break;
			default:
				return;
		}
		event.preventDefault();
		const row = feed.current?.firstElementChild?.children[next];
		if (row instanceof HTMLButtonElement) {
			row.focus({ preventScroll: true });
			row.scrollIntoView({ block: "nearest" });
		}
	}

	return (
		<div
			ref={feed}
			className="w-full min-w-0 overflow-y-auto scroll-py-8 [scrollbar-width:thin]"
			style={{ maxHeight }}
			onScroll={(event) => updateFade(event.currentTarget)}
		>
			<div className="grid gap-1">
				{items.map((item, index) => (
					<motion.button
						key={item.id}
						type="button"
						tabIndex={current === item ? 0 : -1}
						onFocus={() => setActive(item.id)}
						onKeyDown={(event) => navigate(event, index)}
						onClick={() => {
							setActive(item.id);
							onSelect?.(item);
						}}
						initial={reduced ? false : { opacity: 0, x: -12 }}
						animate={{ opacity: 1, x: 0 }}
						transition={{ delay: Math.min(index, 10) * 0.04, duration: 0.3 }}
						className="flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border bg-surface-1 py-2.5 pr-3.5 pl-2.5 text-left hover:brightness-125 focus:border-accent-line focus:bg-accent-soft focus-visible:-outline-offset-2 active:brightness-90"
					>
						<StatusDot tone={item.tone} live={item.live} />
						<span className="flex min-w-0 flex-1 flex-col">
							<span className="truncate text-[13px] text-fg">{item.title}</span>
							{item.detail ? (
								<span className="truncate text-xs text-muted">{item.detail}</span>
							) : null}
						</span>
						<span className="num shrink-0 text-[11px] text-faint">{item.time}</span>
					</motion.button>
				))}
			</div>
		</div>
	);
}
