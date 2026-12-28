import { Eye, EyeSlash, LockKey } from "@phosphor-icons/react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { SecretText } from "@/ui/secret-text";
import { CopyButton } from "./copy-button";
import { IconButton } from "./icon-button";

export interface SecretFieldProps {
	/** Provide the value directly, or resolve it on demand (for an audited server-side reveal). */
	value?: string;
	onReveal?: () => Promise<string>;
	/** Length of the mask shown while hidden, so the real length is not leaked. */
	maskLength?: number;
	/** Re-mask after this many ms. 0 disables. */
	autoHideMs?: number;
	label?: string;
	className?: string;
}

const MASK_CHAR = "\u2022";

export function SecretField({
	value,
	onReveal,
	maskLength = 24,
	autoHideMs = 30_000,
	label = "Secret value",
	className,
}: SecretFieldProps) {
	const [revealed, setRevealed] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const reduce = useReducedMotion();
	const mounted = useRef(true);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		if (revealed === null || autoHideMs <= 0) return;
		const t = window.setTimeout(() => setRevealed(null), autoHideMs);
		return () => window.clearTimeout(t);
	}, [revealed, autoHideMs]);

	async function reveal() {
		setError(null);
		if (value !== undefined) {
			setRevealed(value);
			return;
		}
		if (!onReveal) return;
		setLoading(true);
		try {
			const next = await onReveal();
			if (mounted.current) setRevealed(next);
		} catch (e) {
			if (mounted.current) setError(errorMessage(e, "Could not reveal this secret."));
		} finally {
			if (mounted.current) setLoading(false);
		}
	}

	const shown = revealed !== null;
	return (
		<div className={cn("flex flex-col gap-1.5", className)}>
			<div
				className={cn(
					"relative flex h-8 items-center gap-2 overflow-hidden rounded-md border bg-surface-1 pr-1 pl-2.5",
					error ? "border-danger/60" : "border-line-strong",
				)}
			>
				<LockKey
					aria-hidden
					className={cn("size-4 shrink-0", shown ? "text-accent" : "text-faint")}
				/>
				<div className="num min-w-0 flex-1 truncate text-[13px] text-fg">
					<span className="sr-only">{label}: </span>
					{shown ? (
						<SecretText key={revealed} text={revealed} interval={22} />
					) : (
						<span className="select-none text-faint" aria-hidden>
							{MASK_CHAR.repeat(maskLength)}
						</span>
					)}
					{shown ? null : <span className="sr-only">Hidden</span>}
				</div>
				{shown ? <CopyButton value={revealed} label="Copy secret" /> : null}
				<IconButton
					label={shown ? "Hide secret" : "Reveal secret"}
					size="sm"
					aria-pressed={shown}
					disabled={loading}
					onClick={() => (shown ? setRevealed(null) : reveal())}
					icon={shown ? <EyeSlash /> : <Eye className={loading ? "animate-pulse" : undefined} />}
				/>
				{shown && autoHideMs > 0 && !reduce ? (
					<motion.span
						key={revealed}
						aria-hidden
						className="absolute inset-x-0 bottom-0 h-px origin-left bg-accent"
						initial={{ scaleX: 1 }}
						animate={{ scaleX: 0 }}
						transition={{ duration: autoHideMs / 1000, ease: "linear" }}
					/>
				) : null}
			</div>
			{error ? (
				<p role="alert" className="text-xs text-danger">
					{error}
				</p>
			) : null}
		</div>
	);
}
