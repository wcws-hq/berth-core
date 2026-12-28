import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

const LIGHT =
	"radial-gradient(220px circle at var(--light-x) var(--light-y), oklch(0.82 0.16 160), transparent)";

export function SpotlightTile({
	className,
	children,
	onPointerMove,
	...props
}: HTMLAttributes<HTMLDivElement>) {
	return (
		<div
			{...props}
			className={cn(
				"group/tile relative rounded-lg border bg-surface-1 p-4 transition-transform duration-150 active:scale-[0.995]",
				className,
			)}
			onPointerMove={(event) => {
				onPointerMove?.(event);
				if (event.pointerType === "touch") return;
				const tile = event.currentTarget;
				const bounds = tile.getBoundingClientRect();
				tile.style.setProperty("--light-x", `${event.clientX - bounds.left}px`);
				tile.style.setProperty("--light-y", `${event.clientY - bounds.top}px`);
			}}
		>
			<span
				aria-hidden
				className="pointer-events-none absolute -inset-px rounded-[inherit] opacity-0 transition-opacity group-hover/tile:opacity-100 motion-reduce:hidden"
			>
				<span
					className="absolute inset-0 rounded-[inherit] opacity-[0.09]"
					style={{ background: LIGHT }}
				/>
				<span
					className="absolute inset-0 rounded-[inherit] p-px opacity-70"
					style={{
						background: LIGHT,
						mask: "linear-gradient(black 0 0) content-box, linear-gradient(black 0 0)",
						maskComposite: "exclude",
					}}
				/>
			</span>
			{children}
		</div>
	);
}
