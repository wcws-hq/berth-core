import { useRef } from "react";
import { cn } from "@/lib/cn";

const LINE_PX = 20;
const PAD_PX = 16;

export interface CodeEditorProps {
	value: string;
	onChange: (next: string) => void;
	/** Accessible name of the text area. */
	label: string;
	disabled?: boolean;
	invalid?: boolean;
	placeholder?: string;
	/** The editor grows with its content between these two line counts, then scrolls. */
	minLines?: number;
	maxLines?: number;
	className?: string;
}

/** The numbers shown in the gutter: one per line, and at least one so an empty file still shows "1". */
export function lineNumbers(text: string): number[] {
	const count = text === "" ? 1 : text.split("\n").length;
	return Array.from({ length: count }, (_, i) => i + 1);
}

/**
 * A plain monospace text area with a line-number gutter, for config files. No highlighting, no
 * wrapping: what you see is the file. The gutter scrolls with the text.
 */
export function CodeEditor({
	value,
	onChange,
	label,
	disabled,
	invalid,
	placeholder,
	minLines = 6,
	maxLines = 22,
	className,
}: CodeEditorProps) {
	const gutter = useRef<HTMLDivElement>(null);
	const numbers = lineNumbers(value);
	const visible = Math.min(maxLines, Math.max(minLines, numbers.length));
	const height = visible * LINE_PX + PAD_PX;

	return (
		<div
			className={cn(
				"flex overflow-hidden rounded-md border bg-surface-1 transition-[border-color,box-shadow] duration-150",
				"hover:border-white/20 focus-within:border-accent focus-within:ring-[3px] focus-within:ring-accent/20",
				disabled && "opacity-50",
				invalid ? "border-danger/60" : "border-line-strong",
				className,
			)}
		>
			<div
				ref={gutter}
				aria-hidden
				style={{ height }}
				className="num w-11 shrink-0 select-none overflow-hidden border-r bg-black/40 py-2 pr-2 text-right text-xs leading-5 text-faint"
			>
				{numbers.map((n) => (
					<div key={n}>{n}</div>
				))}
			</div>
			<textarea
				aria-label={label}
				aria-invalid={invalid || undefined}
				value={value}
				disabled={disabled}
				placeholder={placeholder}
				spellCheck={false}
				autoCapitalize="none"
				autoCorrect="off"
				autoComplete="off"
				wrap="off"
				style={{ height }}
				onScroll={(e) => {
					if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
				}}
				onChange={(e) => onChange(e.target.value)}
				className="num block min-w-0 flex-1 resize-none overflow-auto bg-transparent px-2.5 py-2 text-xs leading-5 whitespace-pre text-fg outline-none placeholder:text-faint disabled:cursor-not-allowed"
			/>
		</div>
	);
}
