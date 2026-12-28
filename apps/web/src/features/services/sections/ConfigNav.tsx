import { cn } from "@/lib/cn";
import { ScrollFadeX } from "@/ui/scroll-fade";
import { SectionChip } from "@/ui/section-chip";
import { CONFIG_GROUPS, type ConfigSectionKey, sectionMeta } from "@/ui/section-map";
import { StatusDot } from "@/ui/status-dot";
import type { SectionIssueCount } from "./registry";

type IssueCounts = Partial<Record<ConfigSectionKey, SectionIssueCount>>;

interface NavProps {
	active: ConfigSectionKey | null;
	counts: IssueCounts;
	onSelect: (id: ConfigSectionKey) => void;
}

function IssueDot({ count }: { count: SectionIssueCount | undefined }) {
	if (!count) return null;
	if (count.errors > 0) {
		return <StatusDot tone="danger" label={`${count.errors} to fix`} />;
	}
	if (count.warnings > 0) {
		return <StatusDot tone="warn" label={`${count.warnings} to review`} />;
	}
	return null;
}

function NavItem({
	id,
	active,
	count,
	pill,
	onSelect,
}: {
	id: ConfigSectionKey;
	active: boolean;
	count: SectionIssueCount | undefined;
	/** Pills are the compact form for narrow screens. */
	pill: boolean;
	onSelect: (id: ConfigSectionKey) => void;
}) {
	const meta = sectionMeta(id);
	return (
		<button
			type="button"
			data-tone={meta.tone}
			aria-current={active ? "location" : undefined}
			onClick={() => onSelect(id)}
			className={cn(
				"group flex h-8 items-center gap-2 border text-left text-[13px] whitespace-nowrap transition-colors duration-150",
				"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sec",
				pill ? "shrink-0 rounded-full pr-3 pl-1.5" : "w-full rounded-lg px-1.5",
				active
					? "border-sec-line bg-sec-bg text-fg"
					: "border-transparent text-muted hover:bg-white/[0.04] hover:text-fg",
				pill && !active && "border-line",
			)}
		>
			<SectionChip
				id={id}
				size="xs"
				className={cn(
					"transition-colors duration-150",
					!active && "border-transparent text-sec/80 group-hover:text-sec",
				)}
			/>
			<span className="min-w-0 flex-1 truncate">{meta.label}</span>
			<IssueDot count={count} />
		</button>
	);
}

/** Sticky, grouped index of the configuration panels. Hidden below `lg`, where `ConfigStrip` takes over. */
export function ConfigSidebar({ active, counts, onSelect }: NavProps) {
	return (
		<nav aria-label="Configuration sections" className="max-lg:hidden">
			<div className="sticky top-20 flex flex-col gap-5">
				{CONFIG_GROUPS.map((group) => (
					<div key={group.id} data-tone={group.tone} className="flex flex-col gap-1">
						<p className="flex items-center gap-2 px-1.5 pb-1 font-mono text-[11px] leading-4 tracking-[0.08em] text-sec-fg uppercase">
							{group.label}
							<span aria-hidden className="h-px flex-1 bg-sec-line/50" />
						</p>
						<ul className="flex flex-col gap-0.5">
							{group.sections.map((id) => (
								<li key={id}>
									<NavItem
										id={id}
										active={active === id}
										count={counts[id]}
										pill={false}
										onSelect={onSelect}
									/>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>
		</nav>
	);
}

/** One scrolling row of the same sections for narrow screens. */
export function ConfigStrip({ active, counts, onSelect }: NavProps) {
	return (
		<nav aria-label="Configuration sections" className="lg:hidden">
			<ScrollFadeX revealSelector='[aria-current="location"]' revealKey={active}>
				<ul className="flex w-max gap-1.5 py-1">
					{CONFIG_GROUPS.flatMap((group) => group.sections).map((id) => (
						<li key={id}>
							<NavItem id={id} active={active === id} count={counts[id]} pill onSelect={onSelect} />
						</li>
					))}
				</ul>
			</ScrollFadeX>
		</nav>
	);
}
