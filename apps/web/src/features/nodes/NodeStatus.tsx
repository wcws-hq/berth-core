import { Cloud, Cube } from "@phosphor-icons/react";
import type { RuntimeKind } from "@wcws/shared";
import { Badge } from "@/ui/badge";
import { StatusDot } from "@/ui/status-dot";
import { RUNTIME_LABEL, STATUS_META, type NodeStatus as Status } from "./node-model";

export function NodeStatus({ status, short }: { status: Status; short?: boolean }) {
	const meta = STATUS_META[status];
	return (
		<span className="inline-flex items-center gap-2 text-[13px]">
			<StatusDot tone={meta.tone} live={status === "online"} label={meta.label} />
			<span className={status === "offline" ? "text-danger" : "text-fg"}>
				{short && status === "pending" ? "Pending" : meta.label}
			</span>
		</span>
	);
}

export function RuntimeBadge({ runtime }: { runtime: RuntimeKind }) {
	const Icon = runtime === "docker" ? Cube : Cloud;
	return (
		<Badge tone={runtime === "kubernetes" ? "info" : "neutral"}>
			<Icon aria-hidden className="size-3" />
			{RUNTIME_LABEL[runtime]}
		</Badge>
	);
}

/** Marks the server the control plane itself runs on (single-server installs). */
export function ThisServerChip() {
	return (
		<Badge
			tone="accent"
			size="sm"
			title="Berth runs on this server, and so do the apps you place here"
		>
			This server
		</Badge>
	);
}
