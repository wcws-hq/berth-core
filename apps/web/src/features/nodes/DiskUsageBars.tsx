import type { DiskUsage } from "@wcws/shared";
import { formatBytes } from "@/features/runtime/metrics-model";
import { formatRange, usageBars } from "./cleanup-model";

/**
 * Disk used by the container engine, one bar per category. The lighter part of a bar could be reclaimed: the
 * brighter part certainly would be, the dimmer part only if every image that shares its layers goes too.
 */
export function DiskUsageBars({ disk }: { disk: DiskUsage }) {
	const { bars, reclaimableBytes, reclaimableMaxBytes, inUseBytes } = usageBars(disk);
	return (
		<section aria-label="Disk usage" className="flex flex-col gap-4">
			<div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
				<h3 className="text-[14px] font-medium tracking-tight text-fg">Disk usage</h3>
				<p className="text-xs text-muted">
					<span className="num text-fg">{formatBytes(disk.totalBytes)}</span> in total,{" "}
					<span className="num text-fg">{formatBytes(inUseBytes)}</span> in use,{" "}
					<span className="num text-fg">{formatRange(reclaimableBytes, reclaimableMaxBytes)}</span>{" "}
					could be reclaimed
				</p>
			</div>
			<ul className="grid gap-x-10 gap-y-4 sm:grid-cols-2">
				{bars.map((b) => (
					<li key={b.id} className="flex flex-col gap-1.5">
						<div className="flex items-baseline justify-between gap-3 text-[13px]">
							<span className="text-fg">
								{b.label} <span className="num text-xs text-faint">{b.count}</span>
							</span>
							<span className="num text-right text-xs text-muted">
								{formatBytes(b.sizeBytes)}
								{b.reclaimableMaxBytes > 0
									? `, ${formatRange(b.reclaimableBytes, b.reclaimableMaxBytes)} reclaimable`
									: ""}
							</span>
						</div>
						<meter
							aria-label={`${b.label} disk usage`}
							min={0}
							max={100}
							value={b.percent}
							className="sr-only"
						/>
						<div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
							<div
								className="relative h-full overflow-hidden rounded-full bg-accent"
								style={{ width: `${b.percent}%` }}
							>
								<div
									className="absolute inset-y-0 right-0 bg-white/20"
									style={{ width: `${b.reclaimableMaxPercent}%` }}
								/>
								<div
									className="absolute inset-y-0 right-0 bg-white/40"
									style={{ width: `${b.reclaimablePercent}%` }}
								/>
							</div>
						</div>
					</li>
				))}
			</ul>
			{reclaimableMaxBytes > reclaimableBytes ? (
				<p className="max-w-[70ch] text-xs leading-relaxed text-faint">
					Images share layers, so the exact amount a cleanup frees is not known until it has run.
					Afterwards the history shows the space it really freed on the disk.
				</p>
			) : null}
		</section>
	);
}
