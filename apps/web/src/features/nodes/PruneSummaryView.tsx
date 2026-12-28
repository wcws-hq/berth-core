import { formatBytes } from "@/features/runtime/metrics-model";
import type { PruneSummary } from "./cleanup-model";

const SHOWN_NAMES = 30;

/** What a dry run found, or what a finished run removed, grouped by kind with the names behind each count. */
export function PruneSummaryView({ summary }: { summary: PruneSummary }) {
	return (
		<div className="flex flex-col gap-4" role="status" aria-live="polite">
			<p className="text-[14px] font-medium tracking-tight text-fg">{summary.headline}</p>
			{summary.lines.length > 0 ? (
				<ul className="flex flex-col divide-y rounded-md border">
					{summary.lines.map((line) => (
						<li key={line.kind} className="px-3 py-2.5">
							<div className="flex items-baseline justify-between gap-3 text-[13px]">
								<span className="text-fg">{line.label}</span>
								<span className="num text-muted">
									{line.count}
									{line.bytes === null ? "" : `, ${formatBytes(line.bytes)}`}
								</span>
							</div>
							{line.items.length > 0 ? (
								<details className="mt-1.5">
									<summary className="cursor-pointer text-xs text-muted hover:text-fg">
										Show names
									</summary>
									<ul className="mt-1.5 flex max-h-40 flex-col gap-0.5 overflow-y-auto">
										{line.items.slice(0, SHOWN_NAMES).map((item) => (
											<li
												key={item.id}
												className="num truncate text-xs text-muted"
												title={item.name}
											>
												{item.name}
											</li>
										))}
										{line.items.length > SHOWN_NAMES ? (
											<li className="text-xs text-faint">
												and {line.items.length - SHOWN_NAMES} more
											</li>
										) : null}
									</ul>
								</details>
							) : null}
						</li>
					))}
				</ul>
			) : null}
			{summary.failed > 0 ? (
				<p className="text-xs text-warn">
					{summary.failed} {summary.failed === 1 ? "item" : "items"} could not be removed, for
					example because they became in use meanwhile.
				</p>
			) : null}
			{summary.truncated ? (
				<p className="text-xs text-faint">The lists are cut short. The totals count everything.</p>
			) : null}
		</div>
	);
}
