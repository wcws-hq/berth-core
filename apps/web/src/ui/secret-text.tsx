import { useInView, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

// Long credentials must finish revealing well before the enclosing field auto-hides.
const MAX_REVEAL_MS = 1200;
const SCRAMBLE = "7e3a8915fdb02c64";

export function SecretText({ text, interval }: { text: string; interval: number }) {
	const element = useRef<HTMLSpanElement>(null);
	const visible = useInView(element, { once: true });
	const reduced = useReducedMotion();
	const [count, setCount] = useState(0);
	useEffect(() => {
		if (reduced || !visible || !text) return;
		const duration = Math.min(interval * text.length, MAX_REVEAL_MS);
		const start = performance.now();
		const timer = window.setInterval(() => {
			const progress = (performance.now() - start) / duration;
			if (progress >= 1) window.clearInterval(timer);
			setCount(Math.floor(text.length * progress));
		}, interval);
		return () => window.clearInterval(timer);
	}, [interval, reduced, text, visible]);

	if (reduced || count >= text.length) return <span>{text}</span>;
	const offset = count % SCRAMBLE.length;
	return (
		<span ref={element}>
			<span className="sr-only select-none">{text}</span>
			<span aria-hidden className="select-none">
				{text.slice(0, count)}
				<span className="text-accent">
					{SCRAMBLE.slice(offset)
						.padEnd(text.length - count, SCRAMBLE)
						.slice(0, text.length - count)}
				</span>
			</span>
		</span>
	);
}
