import {
	animate,
	motion,
	useInView,
	useMotionValue,
	useReducedMotion,
	useTransform,
} from "motion/react";
import { useEffect, useRef } from "react";
import { formatStatValue } from "./stat-model";

export function WordReveal({ text, rise = false }: { text: string; rise?: boolean }) {
	const reduced = useReducedMotion();
	if (reduced) return text;
	return (
		<>
			<span className="sr-only select-none">{text}</span>
			<span aria-hidden>
				{Array.from(text.matchAll(/\S+/gu), ({ 0: word, index }, order) => (
					<span key={index}>
						{order > 0 && " "}
						<motion.span
							className="inline-block max-w-full [overflow-wrap:anywhere]"
							initial={{
								opacity: 0,
								y: rise ? "65%" : "-8px",
								filter: rise ? "none" : "blur(6px)",
							}}
							animate={{ opacity: 1, y: rise ? "0%" : "0px", filter: rise ? "none" : "blur(0px)" }}
							transition={{
								duration: rise ? 0.9 : 0.56,
								delay: order * (rise ? 0.055 : 0.045),
								ease: "easeOut",
							}}
						>
							{word}
						</motion.span>
					</span>
				))}
			</span>
		</>
	);
}

interface MetricProps {
	value: number;
	duration: number;
	decimals?: number | undefined;
	prefix?: string | undefined;
	suffix?: string | undefined;
	className?: string;
	whenVisible?: boolean;
}

export function MetricValue({
	value,
	duration,
	decimals,
	prefix,
	suffix = "",
	className,
	whenVisible,
}: MetricProps) {
	const element = useRef<HTMLSpanElement>(null);
	const visible = useInView(element, { once: true, initial: !whenVisible });
	const reduced = useReducedMotion();
	const counter = useMotionValue(0);
	const precision = decimals ?? String(value).split(".")[1]?.length ?? 0;
	const label = formatStatValue(value, decimals, prefix) + suffix;
	const display = useTransform(counter, (current) =>
		current === value ? label : formatStatValue(current, precision, prefix) + suffix,
	);
	useEffect(() => {
		if (reduced || !visible) return;
		const animation = animate(counter, value, { duration, ease: "easeOut" });
		return () => animation.stop();
	}, [counter, duration, reduced, value, visible]);
	return (
		<span ref={element} className={className}>
			<span className="sr-only select-none">{label}</span>
			<motion.span aria-hidden>{reduced ? label : display}</motion.span>
		</span>
	);
}

interface ProgressProps {
	text: string;
	color?: string;
	shineColor?: string;
	speed: number;
	className?: string;
}

export function ProgressText({
	text,
	speed,
	className,
	color = "#b5b5b5",
	shineColor = "#ffffff",
}: ProgressProps) {
	const reduced = useReducedMotion();
	if (reduced)
		return (
			<span className={className} style={{ color }}>
				{text}
			</span>
		);
	return (
		<motion.span
			className={`inline-block bg-clip-text text-transparent forced-colors:text-current ${className ?? ""}`}
			style={{
				backgroundImage: `linear-gradient(110deg, ${color} 38%, ${shineColor} 50%, ${color} 62%)`,
				backgroundSize: "260% 100%",
			}}
			initial={{ backgroundPosition: "100% 50%" }}
			animate={{ backgroundPosition: "0% 50%" }}
			transition={{ repeat: Infinity, duration: speed, ease: "linear" }}
		>
			{text}
		</motion.span>
	);
}
