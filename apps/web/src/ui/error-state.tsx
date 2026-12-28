import { ArrowClockwise, WarningOctagon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { Button } from "./button";

export interface ErrorStateProps {
	title?: string;
	error?: unknown;
	/** Plain-language explanation shown above the technical message. */
	description?: ReactNode;
	onRetry?: () => void;
	retrying?: boolean;
	actions?: ReactNode;
	className?: string;
}

export function ErrorState({
	title = "Could not load this",
	error,
	description,
	onRetry,
	retrying,
	actions,
	className,
}: ErrorStateProps) {
	const detail = error === undefined ? null : errorMessage(error);
	return (
		<div
			role="alert"
			className={cn(
				"flex flex-col items-center justify-center rounded-lg border border-danger/25 bg-danger-soft/40 px-6 py-12 text-center",
				className,
			)}
		>
			<span className="mb-4 grid size-10 place-items-center rounded-lg border border-danger/30 bg-black text-danger">
				<WarningOctagon aria-hidden className="size-5" />
			</span>
			<h2 className="text-[15px] font-medium tracking-tight text-fg">{title}</h2>
			{description ? (
				<p className="mt-1.5 max-w-[46ch] text-[13px] leading-relaxed text-muted">{description}</p>
			) : null}
			{detail ? (
				<p className="num mt-3 max-w-[60ch] break-words rounded-md border border-line bg-black px-2.5 py-1.5 text-xs text-muted">
					{detail}
				</p>
			) : null}
			{onRetry || actions ? (
				<div className="mt-5 flex flex-wrap items-center justify-center gap-2">
					{onRetry ? (
						<Button
							variant="outline"
							onClick={onRetry}
							loading={retrying}
							leadingIcon={<ArrowClockwise className="size-4" />}
						>
							Try again
						</Button>
					) : null}
					{actions}
				</div>
			) : null}
		</div>
	);
}
