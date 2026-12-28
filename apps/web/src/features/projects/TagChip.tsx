import type { CSSProperties } from "react";
import { cn } from "@/lib/cn";
import { type TagLike, tagCss } from "./tag-model";

/** The colour is a palette name mapped to design tokens in `tag-model`; nothing user-supplied reaches CSS. */
const colorVar = (color: TagLike["color"]) => ({ "--tag": tagCss(color) }) as CSSProperties;

export function TagChip({ tag, className }: { tag: TagLike; className?: string }) {
	return (
		<span
			style={colorVar(tag.color)}
			className={cn(
				"inline-flex h-[18px] max-w-40 shrink-0 items-center gap-1 rounded-full border border-(--tag)/30 bg-(--tag)/12 px-1.5 text-[10.5px] leading-none font-medium text-(--tag)",
				className,
			)}
		>
			<span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--tag)" />
			<span className="truncate">{tag.name}</span>
		</span>
	);
}

export function TagSwatch({ color, className }: { color: TagLike["color"]; className?: string }) {
	return (
		<span
			aria-hidden
			style={colorVar(color)}
			className={cn("inline-block size-3 shrink-0 rounded-full bg-(--tag)", className)}
		/>
	);
}

/** Up to `max` chips, then `+n`. Chips never wrap onto a third line on a tile. */
export function TagChips({
	tags,
	max = 4,
	className,
}: {
	tags: readonly TagLike[];
	max?: number;
	className?: string;
}) {
	if (tags.length === 0) return null;
	const shown = tags.slice(0, max);
	const rest = tags.length - shown.length;
	return (
		<ul className={cn("flex flex-wrap items-center gap-1", className)} aria-label="Tags">
			{shown.map((t) => (
				<li key={t.id}>
					<TagChip tag={t} />
				</li>
			))}
			{rest > 0 ? (
				<li
					className="num text-[10.5px] text-faint"
					title={tags
						.slice(max)
						.map((t) => t.name)
						.join(", ")}
				>
					+{rest}
				</li>
			) : null}
		</ul>
	);
}
