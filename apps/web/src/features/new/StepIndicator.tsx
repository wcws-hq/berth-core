import { cn } from "@/lib/cn";

export interface StepInfo {
	id: string;
	label: string;
}

/**
 * Where the person is in a short flow: a slim bar per step with its name. Not clickable; it only tells where
 * you are. The current step is announced to screen readers through `aria-current`.
 */
export function StepIndicator({
	steps,
	current,
	label = "Progress",
}: {
	steps: readonly StepInfo[];
	current: string;
	label?: string;
}) {
	const at = steps.findIndex((s) => s.id === current);
	return (
		<ol aria-label={label} className="flex w-full items-start gap-3">
			{steps.map((s, i) => {
				const state = i < at ? "done" : i === at ? "current" : "todo";
				return (
					<li
						key={s.id}
						aria-current={state === "current" ? "step" : undefined}
						className="flex min-w-0 flex-1 flex-col gap-2"
					>
						<span
							aria-hidden
							className={cn(
								"h-0.5 rounded-full transition-colors duration-300",
								state === "todo" ? "bg-line-strong" : "bg-accent",
							)}
						/>
						<span
							className={cn(
								"truncate text-xs font-medium",
								state === "current" ? "text-fg" : state === "done" ? "text-muted" : "text-faint",
							)}
						>
							<span className="sr-only">
								{state === "done" ? "Done: " : state === "current" ? "Current step: " : "Next: "}
							</span>
							{s.label}
						</span>
					</li>
				);
			})}
		</ol>
	);
}
