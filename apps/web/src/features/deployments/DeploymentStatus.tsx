import type { DeploymentStatus as Status } from "@wcws/shared";
import { StatusDot } from "@/ui/status-dot";
import { ProgressText } from "@/ui/text-motion";
import { STATUS_META } from "./deployment-model";

/** Dot plus word. In-flight pipeline stages shimmer; queued and finished states stay still. */
export function DeploymentStatus({ status }: { status: Status }) {
	const meta = STATUS_META[status];
	const working = meta.live && status !== "queued";
	return (
		<span className="inline-flex items-center gap-2 text-[13px]">
			<StatusDot tone={meta.tone} live={working} label={meta.label} />
			{working ? (
				<ProgressText text={meta.label} color="#a1a1aa" shineColor="#f4f4f5" speed={2.2} />
			) : (
				<span className={status === "failed" ? "text-danger" : "text-fg"}>{meta.label}</span>
			)}
		</span>
	);
}
