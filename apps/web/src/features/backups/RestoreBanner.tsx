import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { StatusDot } from "@/ui/status-dot";
import { ProgressText } from "@/ui/text-motion";
import type { BackupEventView } from "./backup-model";

/** Live state of the latest restore, fed by `backup.events`. */
export function RestoreBanner({ restore }: { restore: BackupEventView | null }) {
	if (!restore) return null;
	const volume = restore.volume ? ` of volume ${restore.volume}` : "";
	return (
		<div
			role="status"
			aria-live="polite"
			className="flex items-center gap-2.5 rounded-lg border border-line-strong px-3 py-2.5 text-[13px]"
		>
			{restore.status === "running" ? (
				<StatusDot tone="accent" live />
			) : restore.status === "succeeded" ? (
				<CheckCircle aria-hidden weight="fill" className="size-4 text-success" />
			) : (
				<WarningCircle aria-hidden weight="fill" className="size-4 text-danger" />
			)}
			<span className="font-medium text-fg">
				{restore.status === "running" ? (
					<ProgressText
						text={restore.volume ? `Restoring volume ${restore.volume}` : "Restoring data"}
						speed={3}
					/>
				) : restore.status === "succeeded" ? (
					`Restore${volume} finished`
				) : (
					`Restore${volume} failed`
				)}
			</span>
			{restore.error ? (
				<span className="min-w-0 truncate text-xs text-danger">{restore.error}</span>
			) : null}
		</div>
	);
}
