import { Check, Copy, WarningCircle } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { IconButton } from "./icon-button";

type CopyState = "idle" | "copied" | "failed";

export interface CopyButtonProps {
	value: string;
	className?: string;
	size?: "sm" | "md";
	label?: string;
}

export function CopyButton({ value, className, size = "sm", label = "Copy" }: CopyButtonProps) {
	const [state, setState] = useState<CopyState>("idle");
	const timer = useRef<number | undefined>(undefined);

	useEffect(() => () => window.clearTimeout(timer.current), []);

	async function onCopy() {
		const ok = await copyText(value);
		setState(ok ? "copied" : "failed");
		window.clearTimeout(timer.current);
		timer.current = window.setTimeout(() => setState("idle"), 1600);
	}

	return (
		<IconButton
			label={state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
			size={size}
			className={cn(
				state === "copied" && "text-accent",
				state === "failed" && "text-danger",
				className,
			)}
			onClick={onCopy}
			icon={
				<AnimatePresence mode="popLayout" initial={false}>
					<motion.span
						key={state}
						className="flex"
						initial={{ opacity: 0, scale: 0.6 }}
						animate={{ opacity: 1, scale: 1 }}
						exit={{ opacity: 0, scale: 0.6 }}
						transition={{ duration: 0.14 }}
					>
						{state === "copied" ? (
							<Check weight="bold" />
						) : state === "failed" ? (
							<WarningCircle />
						) : (
							<Copy />
						)}
					</motion.span>
				</AnimatePresence>
			}
		/>
	);
}
