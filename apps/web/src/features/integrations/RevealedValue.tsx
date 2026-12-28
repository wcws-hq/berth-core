import { EyeSlash, LockKey } from "@phosphor-icons/react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect } from "react";
import { cn } from "@/lib/cn";
import { CopyButton } from "@/ui/copy-button";
import { IconButton } from "@/ui/icon-button";
import { SecretText } from "@/ui/secret-text";

export interface RevealedValueProps {
	/** Already fetched through an audited call; this component only displays it. */
	value: string;
	label: string;
	onHide: () => void;
	/** Hides itself after this many ms. */
	autoHideMs?: number;
	className?: string;
}

/**
 * A secret the server has just returned: scrambles into view, can be copied, and removes itself
 * from memory when hidden or after `autoHideMs`.
 */
export function RevealedValue({
	value,
	label,
	onHide,
	autoHideMs = 30_000,
	className,
}: RevealedValueProps) {
	const reduce = useReducedMotion();
	useEffect(() => {
		const t = window.setTimeout(onHide, autoHideMs);
		return () => window.clearTimeout(t);
	}, [onHide, autoHideMs]);

	return (
		<div
			className={cn(
				"relative flex min-h-8 items-start gap-2 overflow-hidden rounded-md border border-accent-line bg-surface-1 py-1.5 pr-1 pl-2.5",
				className,
			)}
		>
			<LockKey aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />
			<div className="num min-w-0 flex-1 text-[13px] leading-5 break-all text-fg">
				<span className="sr-only">{label}: </span>
				<SecretText key={value} text={value} interval={14} />
			</div>
			<CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
			<IconButton
				label={`Hide ${label.toLowerCase()}`}
				size="sm"
				icon={<EyeSlash />}
				onClick={onHide}
			/>
			{reduce ? null : (
				<motion.span
					key={value}
					aria-hidden
					className="absolute inset-x-0 bottom-0 h-px origin-left bg-accent"
					initial={{ scaleX: 1 }}
					animate={{ scaleX: 0 }}
					transition={{ duration: autoHideMs / 1000, ease: "linear" }}
				/>
			)}
		</div>
	);
}
