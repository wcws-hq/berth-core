import { ArrowUUpLeft, Check, Minus, SkipForward, X } from "@phosphor-icons/react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";
import { useMediaQuery } from "@/lib/use-media-query";
import {
	buildTimeline,
	formatStageDuration,
	STATE_WORD,
	type StageState,
	type StageView,
	type TimelineInput,
} from "@/ui/deploy-timeline-model";
import { ProgressText } from "@/ui/text-motion";

export interface DeployTimelineProps
	extends Pick<
		TimelineInput,
		"status" | "failedAt" | "skipped" | "durationsMs" | "rolledBackFrom"
	> {
	orientation?: "horizontal" | "vertical" | "auto";
	size?: "md" | "compact";
	className?: string;
}

const MD_QUERY = "(min-width: 768px)";

const DOT_CLASS: Record<StageState, string> = {
	pending: "border-line-strong bg-transparent",
	running: "border-accent bg-accent-soft",
	done: "border-accent-line bg-accent-soft text-accent",
	failed: "border-danger/50 bg-danger-soft text-danger",
	cancelled: "border-warn/50 bg-warn-soft text-warn",
	rolled_back: "border-warn/50 bg-warn-soft text-warn",
	skipped: "border-dashed border-line-strong text-faint",
};

const LABEL_CLASS: Record<StageState, string> = {
	pending: "text-faint",
	running: "text-fg",
	done: "text-fg",
	failed: "text-danger",
	cancelled: "text-warn",
	rolled_back: "text-warn",
	skipped: "text-faint",
};

/** Rail colour is decided by the stage it leads into. */
const RAIL_FILL: Partial<Record<StageState, string>> = {
	running: "bg-accent",
	done: "bg-accent",
	failed: "bg-danger",
	cancelled: "bg-warn",
	rolled_back: "bg-warn",
};

interface Motion {
	/** False on first paint and under reduced motion: jump straight to the final state. */
	travel: boolean;
	reduce: boolean;
}

function StageIcon({ state, px, motionOn }: { state: StageState; px: number; motionOn: boolean }) {
	const props = { size: px, weight: "bold", "aria-hidden": true } as const;
	switch (state) {
		case "done":
			return (
				<motion.span
					className="grid place-items-center"
					initial={motionOn ? { scale: 0.3 } : false}
					animate={{ scale: 1 }}
					transition={{ type: "spring", stiffness: 520, damping: 14, delay: 0.38 }}
				>
					<Check {...props} />
				</motion.span>
			);
		case "failed":
			return <X {...props} />;
		case "cancelled":
			return <Minus {...props} />;
		case "rolled_back":
			return <ArrowUUpLeft {...props} />;
		case "skipped":
			return <SkipForward {...props} weight="regular" />;
		case "running":
			return (
				<span
					className={px > 10 ? "size-1.5 rounded-full bg-accent" : "size-1 rounded-full bg-accent"}
				/>
			);
		case "pending":
			return null;
	}
}

function StageDot({
	state,
	compact,
	travel,
}: {
	state: StageState;
	compact: boolean;
	travel: boolean;
}) {
	return (
		<span
			className={cn("relative grid shrink-0 place-items-center", compact ? "size-3.5" : "size-5")}
		>
			{state === "running" && (
				<span aria-hidden className="absolute inset-0 rounded-full bg-accent animate-pulse-ring" />
			)}
			<motion.span
				key={state}
				initial={travel ? { scale: 0.5, opacity: 0 } : false}
				animate={{ scale: 1, opacity: 1 }}
				transition={{ type: "spring", stiffness: 420, damping: 22, delay: travel ? 0.3 : 0 }}
				className={cn(
					"relative grid size-full place-items-center rounded-full border",
					DOT_CLASS[state],
				)}
			>
				<StageIcon state={state} px={compact ? 8 : 12} motionOn={travel} />
			</motion.span>
		</span>
	);
}

function Rail({
	into,
	dashed,
	vertical,
	motionState,
}: {
	into: StageState;
	dashed: boolean;
	vertical: boolean;
	motionState: Motion;
}) {
	if (dashed) {
		return (
			<span
				aria-hidden
				className={cn(
					"border-dashed border-line-strong",
					vertical ? "mx-auto my-1 min-h-6 flex-1 border-l-2" : "mx-2 min-w-3 flex-1 border-t-2",
				)}
			/>
		);
	}
	const fill = RAIL_FILL[into];
	const flowing = into === "running" && !motionState.reduce;
	const transition = motionState.travel
		? { duration: 0.45, ease: [0.16, 1, 0.3, 1] as const }
		: { duration: 0 };
	return (
		<span
			aria-hidden
			className={cn(
				"relative flex-1 overflow-hidden bg-line",
				vertical ? "mx-auto my-1 min-h-6 w-0.5" : "mx-2 h-0.5 min-w-3 self-center",
			)}
		>
			<motion.span
				initial={false}
				animate={vertical ? { scaleY: fill ? 1 : 0 } : { scaleX: fill ? 1 : 0 }}
				transition={transition}
				style={{ transformOrigin: vertical ? "top" : "left" }}
				className={cn("absolute inset-0", fill)}
			/>
			{flowing &&
				(vertical ? (
					<motion.span
						className="absolute inset-x-0 top-0 h-1/2 bg-[linear-gradient(180deg,transparent,rgb(255_255_255/0.6),transparent)]"
						animate={{ y: ["-100%", "200%"] }}
						transition={{ duration: 1.2, ease: "linear", repeat: Number.POSITIVE_INFINITY }}
					/>
				) : (
					<span className="absolute inset-y-0 left-0 w-1/2 bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.6),transparent)] animate-rail-flow" />
				))}
		</span>
	);
}

function StageLabel({
	stage,
	compact,
	vertical,
}: {
	stage: StageView;
	compact: boolean;
	vertical: boolean;
}) {
	const text = cn("font-medium", compact ? "text-xs" : "text-[13px]");
	return (
		<div
			className={cn(
				"min-w-0",
				vertical ? "pb-5 pt-0.5" : compact ? "mt-1.5" : "mt-2",
				compact && "max-lg:sr-only",
			)}
		>
			{stage.state === "running" ? (
				<ProgressText
					text={stage.label}
					color="#f4f4f5"
					shineColor="#4ce3a0"
					speed={2}
					className={cn("block!", text)}
				/>
			) : (
				<span className={cn("block truncate", text, LABEL_CLASS[stage.state])}>{stage.label}</span>
			)}
			{stage.durationMs !== undefined && (
				<span className="num mt-0.5 block text-xs text-faint">
					{formatStageDuration(stage.durationMs)}
				</span>
			)}
			<span className="sr-only">{STATE_WORD[stage.state]}</span>
		</div>
	);
}

/** Arc under the stages returning to the start, drawn as a rect whose clipped top edge is never seen. */
function RollbackArc({
	failedIndex,
	count,
	travel,
}: {
	failedIndex: number;
	count: number;
	travel: boolean;
}) {
	const span = (failedIndex / count) * 100;
	return (
		<div className="relative mt-1 h-8" data-testid="rollback-arc">
			{failedIndex > 0 && (
				<>
					<svg aria-hidden className="absolute inset-0 size-full" fill="none">
						<motion.rect
							x={10}
							y={-40}
							width={`${span}%`}
							height={56}
							rx={10}
							stroke="var(--warn)"
							strokeWidth={1.5}
							strokeLinecap="round"
							initial={travel ? { pathLength: 0 } : false}
							animate={{ pathLength: 1 }}
							transition={{ duration: 1.1, ease: "easeInOut" }}
						/>
					</svg>
					<motion.svg
						aria-hidden
						width={10}
						height={7}
						viewBox="0 0 10 7"
						fill="none"
						className="absolute left-[5px] top-0"
						initial={travel ? { opacity: 0 } : false}
						animate={{ opacity: 1 }}
						transition={{ delay: travel ? 1 : 0, duration: 0.2 }}
					>
						<path
							d="M1 6 5 1 9 6"
							stroke="var(--warn)"
							strokeWidth={1.5}
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</motion.svg>
				</>
			)}
			<RollbackLabel className="absolute left-1/2 top-4 -translate-x-1/2 -translate-y-1/2 bg-bg px-2" />
		</div>
	);
}

function RollbackLabel({ className }: { className?: string }) {
	return (
		<span
			className={cn(
				"flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-warn",
				className,
			)}
		>
			<ArrowUUpLeft aria-hidden size={12} weight="bold" />
			Rolled back to previous revision
		</span>
	);
}

export function DeployTimeline({
	status,
	failedAt,
	skipped,
	durationsMs,
	rolledBackFrom,
	orientation = "auto",
	size = "md",
	className,
}: DeployTimelineProps) {
	const reduced = useReducedMotion() ?? false;
	const isMd = useMediaQuery(MD_QUERY);
	// Children mount with `initial={false}` on first paint; only later changes travel.
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);

	const compact = size === "compact";
	const vertical = !compact && (orientation === "vertical" || (orientation === "auto" && !isMd));
	const timeline = buildTimeline({ status, failedAt, skipped, durationsMs, rolledBackFrom });
	const { stages } = timeline;
	const motionState: Motion = { travel: mounted && !reduced, reduce: reduced };
	const failedIndex = stages.findIndex((s) => s.state === "failed");

	return (
		<div className={cn("min-w-0", className)}>
			<ol
				aria-label="Deployment pipeline"
				className={cn("flex", vertical ? "flex-col" : "items-start")}
			>
				{stages.map((stage, i) => {
					const next = stages[i + 1];
					return (
						<li
							key={stage.key}
							data-stage={stage.key}
							data-state={stage.state}
							aria-current={stage.state === "running" ? "step" : undefined}
							className={cn(
								"flex min-w-0",
								vertical
									? "flex-row gap-3"
									: cn("flex-col", compact ? "flex-none lg:min-w-20 lg:flex-1" : "flex-1"),
							)}
						>
							<div className={cn("flex", vertical ? "flex-col items-center" : "items-center")}>
								<StageDot state={stage.state} compact={compact} travel={motionState.travel} />
								{next && (
									<Rail
										into={next.state}
										dashed={next.state === "skipped" || stage.state === "skipped"}
										vertical={vertical}
										motionState={motionState}
									/>
								)}
							</div>
							<StageLabel stage={stage} compact={compact} vertical={vertical} />
						</li>
					);
				})}
			</ol>
			{timeline.rolledBack &&
				(vertical || compact ? (
					<RollbackLabel className={cn("mt-1", compact && "max-lg:sr-only")} />
				) : (
					<RollbackArc
						failedIndex={failedIndex}
						count={stages.length}
						travel={motionState.travel}
					/>
				))}
		</div>
	);
}
