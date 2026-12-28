import { StatusDot } from "@/ui/status-dot";
import { RUN_LABEL, RUN_TONE, type RunStatus } from "./backup-model";

export function RunStatusDot({ status }: { status: RunStatus }) {
	return (
		<StatusDot tone={RUN_TONE[status]} live={status === "running"} label={RUN_LABEL[status]} />
	);
}
