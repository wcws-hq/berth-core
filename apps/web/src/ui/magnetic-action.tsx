import { motion, useReducedMotion, useSpring } from "motion/react";
import { type ReactNode, useEffect, useRef } from "react";

interface MagneticActionProps {
	children: ReactNode;
	padding: number;
	limit: number;
	disabled?: boolean | undefined;
	fullWidth?: boolean;
}

const SPRING = { stiffness: 240, damping: 24 };

export function MagneticAction({
	children,
	padding,
	limit,
	disabled,
	fullWidth,
}: MagneticActionProps) {
	const anchor = useRef<HTMLDivElement>(null);
	const reduced = useReducedMotion();
	const x = useSpring(0, SPRING);
	const y = useSpring(0, SPRING);
	useEffect(() => {
		const node = anchor.current;
		if (!node || reduced || disabled) return;
		function reset() {
			x.set(0);
			y.set(0);
		}
		const track = (event: PointerEvent) => {
			if (event.pointerType !== "mouse") return;
			const rect = node.getBoundingClientRect();
			const dx = event.clientX - rect.left - rect.width / 2;
			const dy = event.clientY - rect.top - rect.height / 2;
			if (Math.abs(dx) > rect.width / 2 + padding || Math.abs(dy) > rect.height / 2 + padding)
				return reset();
			const factor = Math.max(6, Math.hypot(dx, dy) / limit);
			x.set(dx / factor);
			y.set(dy / factor);
		};
		window.addEventListener("pointermove", track);
		document.documentElement.addEventListener("pointerleave", reset);
		window.addEventListener("blur", reset);
		return () => {
			window.removeEventListener("pointermove", track);
			document.documentElement.removeEventListener("pointerleave", reset);
			window.removeEventListener("blur", reset);
			x.jump(0);
			y.jump(0);
		};
	}, [disabled, limit, padding, reduced, x, y]);
	return (
		<div ref={anchor} className={fullWidth ? "block" : "inline-block"}>
			<motion.div style={{ x, y }}>{children}</motion.div>
		</div>
	);
}
