import type { Range } from "./guide-search";

/** Text with the given ranges wrapped in <mark>. Ranges must be sorted and not overlap. */
export function Marked({ text, marks }: { text: string; marks: readonly Range[] }) {
	if (marks.length === 0) return <>{text}</>;
	const parts: { key: number; text: string; hit: boolean }[] = [];
	let at = 0;
	for (const [start, end] of marks) {
		if (start > at) parts.push({ key: at, text: text.slice(at, start), hit: false });
		parts.push({ key: start, text: text.slice(start, end), hit: true });
		at = end;
	}
	if (at < text.length) parts.push({ key: at, text: text.slice(at), hit: false });
	return (
		<>
			{parts.map((part) =>
				part.hit ? (
					<mark key={part.key} className="rounded-xs bg-accent/20 px-px text-fg">
						{part.text}
					</mark>
				) : (
					<span key={part.key}>{part.text}</span>
				),
			)}
		</>
	);
}
