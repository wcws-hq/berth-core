import { TerminalWindow } from "@phosphor-icons/react";
import { CopyButton } from "@/ui/copy-button";

/** A shell command on a dark strip with a copy button. Long commands wrap instead of scrolling sideways. */
export function CommandBlock({ command }: { command: string }) {
	return (
		<div className="flex items-start gap-2 rounded-lg border border-line-strong bg-black px-3 py-2">
			<TerminalWindow aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
			<code className="num min-w-0 flex-1 break-words text-[13px] text-fg">{command}</code>
			<CopyButton value={command} label="Copy command" />
		</div>
	);
}
