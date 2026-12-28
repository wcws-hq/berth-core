import { Leaf } from "@phosphor-icons/react";
import { EmptyState } from "@/ui/empty-state";
import { CleanupHistory } from "./CleanupHistory";
import { CleanupNow } from "./CleanupNow";
import { CleanupSchedule } from "./CleanupSchedule";

/** The Cleanup tab of a server: a manual cleanup with a preview, the automatic schedule and the history. */
export function NodeCleanup({
	node,
	canUpdate,
}: {
	node: {
		id: string;
		name: string;
		status: string;
		runtime: string;
		capabilities: readonly string[];
	};
	canUpdate: boolean;
}) {
	if (node.runtime !== "docker") {
		return (
			<EmptyState
				variant="inline"
				icon={Leaf}
				title="Kubernetes cleans up after itself"
				description="The cluster garbage-collects unused images and finished pods. Cleanup is only offered for Docker servers."
			/>
		);
	}
	const canBuild = node.capabilities.includes("build");
	return (
		<div className="flex flex-col gap-10">
			<CleanupNow
				nodeId={node.id}
				nodeName={node.name}
				online={node.status === "online"}
				canBuild={canBuild}
				canRun={canUpdate}
			/>
			<div className="border-t" />
			<CleanupSchedule nodeId={node.id} canBuild={canBuild} canEdit={canUpdate} />
			<div className="border-t" />
			<CleanupHistory nodeId={node.id} />
		</div>
	);
}
