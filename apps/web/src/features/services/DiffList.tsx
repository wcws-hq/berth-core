import { Minus, PencilSimple, Plus } from "@phosphor-icons/react";
import { cn } from "@/lib/cn";
import { type DiffEntry, type DiffKind, groupDiff } from "./spec-diff";

const KIND: Record<DiffKind, { label: string; className: string; Icon: typeof Plus }> = {
	added: { label: "Added", className: "text-success", Icon: Plus },
	removed: { label: "Removed", className: "text-danger", Icon: Minus },
	changed: { label: "Changed", className: "text-warn", Icon: PencilSimple },
};

function Value({ text, tone }: { text: string; tone: "old" | "new" }) {
	return (
		<code
			className={cn(
				"num max-w-full break-all rounded-xs px-1 py-px text-xs",
				tone === "old"
					? "bg-danger-soft text-danger line-through decoration-danger/40"
					: "bg-accent-soft text-accent",
			)}
		>
			{text === "" ? '""' : text}
		</code>
	);
}

export function DiffList({
	entries,
	emptyLabel = "No differences.",
}: {
	entries: readonly DiffEntry[];
	emptyLabel?: string;
}) {
	if (entries.length === 0) {
		return <p className="text-[13px] text-muted">{emptyLabel}</p>;
	}
	return (
		<div className="flex flex-col gap-5">
			{groupDiff(entries).map(([section, list]) => (
				<section key={section} aria-label={section}>
					<h4 className="eyebrow mb-2">{section}</h4>
					<ul className="divide-y rounded-lg border">
						{list.map((e) => {
							const { Icon, label, className } = KIND[e.kind];
							return (
								<li key={e.path} className="flex items-start gap-3 px-3 py-2">
									<span className={cn("mt-0.5 shrink-0", className)} title={label}>
										<Icon aria-hidden className="size-3.5" weight="bold" />
										<span className="sr-only">{label}</span>
									</span>
									<div className="min-w-0 flex-1">
										<p className="num break-all text-xs text-fg">{e.path}</p>
										<div className="mt-1 flex flex-wrap items-center gap-1.5">
											{e.before !== undefined ? <Value text={e.before} tone="old" /> : null}
											{e.before !== undefined && e.after !== undefined ? (
												<span aria-hidden className="text-faint">
													to
												</span>
											) : null}
											{e.after !== undefined ? <Value text={e.after} tone="new" /> : null}
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			))}
		</div>
	);
}
