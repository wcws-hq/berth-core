import { CaretRight } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";

export interface Crumb {
	label: ReactNode;
	to?: string;
	icon?: ReactNode;
}

export function Breadcrumbs({ items, className }: { items: readonly Crumb[]; className?: string }) {
	return (
		<nav aria-label="Breadcrumb" className={cn("min-w-0", className)}>
			<ol className="flex min-w-0 items-center gap-1.5 text-[13px]">
				{items.map((c, i) => {
					const last = i === items.length - 1;
					const body = (
						<span className="inline-flex min-w-0 items-center gap-1.5">
							{c.icon}
							<span className="truncate">{c.label}</span>
						</span>
					);
					return (
						<li
							// earlier crumbs drop away first on narrow screens
							key={c.to ?? (typeof c.label === "string" ? c.label : "current")}
							className={cn(
								"flex min-w-0 items-center gap-1.5",
								!last && i < items.length - 2 && "max-sm:hidden",
							)}
						>
							{c.to && !last ? (
								<Link
									to={c.to}
									className="rounded-xs text-muted transition-colors hover:text-fg focus-ring"
								>
									{body}
								</Link>
							) : (
								<span
									aria-current={last ? "page" : undefined}
									className={last ? "text-fg" : "text-muted"}
								>
									{body}
								</span>
							)}
							{last ? null : <CaretRight aria-hidden className="size-3 shrink-0 text-faint" />}
						</li>
					);
				})}
			</ol>
		</nav>
	);
}
