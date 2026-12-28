import { cn } from "@/lib/cn";

/**
 * The mark is a small boat moored at a quay: a flat hull in the accent colour above a
 * straight quay line, with a mast and one sail. Keep it in step with apps/web/public/favicon.svg.
 */
export function LogoMark({ className }: { className?: string }) {
	return (
		<svg
			viewBox="0 0 32 32"
			fill="none"
			aria-hidden
			className={cn("size-6 shrink-0", className)}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<rect
				x="1"
				y="1"
				width="30"
				height="30"
				rx="8"
				className="fill-black stroke-white/15"
				strokeWidth="1"
			/>
			<path d="M16 6.5v10" className="stroke-white" strokeWidth="2.2" />
			<path d="M18.5 8.5l5 7.5h-5z" className="fill-white" />
			<path d="M7.5 17.5h17l-3 4.5h-11z" className="fill-accent stroke-accent" strokeWidth="1" />
			<path d="M6.5 25h19" className="stroke-accent" strokeWidth="2.2" />
		</svg>
	);
}

export function Wordmark({ className, compact }: { className?: string; compact?: boolean }) {
	return (
		<span className={cn("inline-flex items-center gap-2.5", className)}>
			<LogoMark />
			{compact ? (
				<span className="sr-only">Berth</span>
			) : (
				<span className="text-[14px] font-semibold tracking-tight text-fg">Berth</span>
			)}
		</span>
	);
}
