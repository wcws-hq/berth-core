import { ArrowRight, BookOpenText, CheckCircle, Circle, X } from "@phosphor-icons/react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { IconButton } from "@/ui/icon-button";
import { Skeleton } from "@/ui/skeleton";
import { nextStep } from "./checklist-model";
import { useChecklist, useChecklistDismissal } from "./use-checklist";

export interface GettingStartedChecklistProps {
	/** `overview` hides itself once finished or dismissed; `help` explains what is going on instead. */
	variant: "overview" | "help";
	className?: string;
}

/** The first steps with a new installation, ticked from real data and linked to the right screen and guide. */
export function GettingStartedChecklist({ variant, className }: GettingStartedChecklistProps) {
	const { items, progress, loading } = useChecklist();
	const { dismissed, dismiss, restore } = useChecklistDismissal();

	if (dismissed) {
		return variant === "help" ? (
			<p className={cn("text-[13px] text-muted", className)}>
				The getting started checklist is hidden.{" "}
				<button
					type="button"
					onClick={restore}
					className="rounded-xs text-accent underline underline-offset-4 focus-ring"
				>
					Show it again
				</button>
			</p>
		) : null;
	}
	if (loading) {
		return (
			<div
				role="status"
				aria-busy="true"
				aria-label="Loading the getting started checklist"
				className={cn("flex flex-col gap-2", className)}
			>
				<Skeleton className="h-6 w-48" />
				<Skeleton className="h-14 w-full" />
				<Skeleton className="h-14 w-full" />
			</div>
		);
	}
	if (items.length === 0) return null;
	if (progress.complete && variant === "overview") return null;

	const next = nextStep(items);
	const percent = Math.round((progress.done / progress.total) * 100);
	return (
		<section
			aria-labelledby="getting-started-title"
			data-tone="overview"
			className={cn("min-w-0 rounded-xl border border-sec-line/50 bg-sec-bg/40", className)}
		>
			<div className="flex items-start gap-3 px-4 pt-4 pb-3 sm:px-5">
				<div className="min-w-0 flex-1">
					<h2 id="getting-started-title" className="text-[15px] font-medium tracking-tight text-fg">
						{progress.complete ? "Everything is set up" : "Getting started"}
					</h2>
					<p className="mt-0.5 text-xs text-muted">
						<span className="num">
							{progress.done} of {progress.total}
						</span>{" "}
						steps done
						{progress.complete ? ". You can hide this checklist now." : null}
					</p>
					<div
						role="progressbar"
						aria-label="Getting started progress"
						aria-valuemin={0}
						aria-valuemax={progress.total}
						aria-valuenow={progress.done}
						className="mt-3 h-1 overflow-hidden rounded-full bg-white/[0.08]"
					>
						<div
							className="h-full w-full origin-left rounded-full bg-sec transition-transform duration-500 ease-out motion-reduce:transition-none"
							style={{ transform: `scaleX(${percent / 100})` }}
						/>
					</div>
				</div>
				<IconButton label="Hide checklist" size="sm" icon={<X />} onClick={dismiss} />
			</div>
			<ol className="divide-y divide-sec-line/25 border-t border-sec-line/25">
				{items.map((item) => {
					const isNext = next?.id === item.id;
					return (
						<li
							key={item.id}
							className={cn(
								"flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5",
								isNext && "bg-sec-bg",
							)}
						>
							{item.done ? (
								<CheckCircle aria-hidden weight="fill" className="size-5 shrink-0 text-sec" />
							) : (
								<Circle aria-hidden className="size-5 shrink-0 text-faint" />
							)}
							<div className="min-w-0 flex-1 basis-48">
								<p
									className={cn(
										"text-[13.5px] font-medium",
										item.done ? "text-muted line-through decoration-faint/60" : "text-fg",
									)}
								>
									{item.title}
									<span className="sr-only">{item.done ? " (done)" : " (not done yet)"}</span>
								</p>
								<p className="mt-0.5 text-xs text-muted">{item.hint}</p>
							</div>
							<div className="flex shrink-0 items-center gap-1 pl-8 sm:pl-0">
								<Link
									to={`/help/${item.guide}`}
									className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted transition-colors hover:bg-white/[0.06] hover:text-fg focus-ring"
									aria-label={`Read the guide: ${item.title}`}
								>
									<BookOpenText aria-hidden className="size-3.5" />
									Guide
								</Link>
								{item.done ? null : (
									<Link
										to={item.to}
										className={cn(
											"inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-[transform,background-color,border-color] active:scale-[0.98] focus-ring",
											isNext
												? "border-sec bg-sec/20 text-sec-fg hover:bg-sec/30"
												: "border-line-strong text-fg hover:bg-white/[0.05]",
										)}
									>
										Open
										<ArrowRight aria-hidden className="size-3.5" />
									</Link>
								)}
							</div>
						</li>
					);
				})}
			</ol>
		</section>
	);
}
