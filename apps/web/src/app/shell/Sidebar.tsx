import { SidebarSimple } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { motion } from "motion/react";
import { NavLink } from "react-router";
import { BrandedWordmark } from "@/features/branding/BrandedWordmark";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { IconButton } from "@/ui/icon-button";
import { SectionChip } from "@/ui/section-chip";
import { sectionMeta } from "@/ui/section-map";
import { Tooltip } from "@/ui/tooltip";
import { HELP_ITEM, NAV_GROUPS, type NavItem, SETTINGS_ITEM } from "../nav";

function SidebarLink({
	item,
	collapsed,
	onNavigate,
}: {
	item: NavItem;
	collapsed: boolean;
	onNavigate?: () => void;
}) {
	const meta = sectionMeta(item.section);
	return (
		<Tooltip content={item.label} side="right" disabled={!collapsed}>
			<NavLink
				to={item.path}
				onClick={onNavigate}
				aria-label={collapsed ? item.label : undefined}
				data-tone={meta.tone}
				className={({ isActive }) =>
					cn(
						"group/link relative flex h-9 items-center gap-2.5 rounded-md px-2 text-[13px] text-muted outline-none",
						"transition-[color,background-color,transform] duration-150 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100",
						"hover:bg-white/[0.05] hover:text-fg focus-visible:ring-2 focus-visible:ring-sec",
						isActive && "bg-sec-bg text-fg hover:bg-sec-bg",
						collapsed && "justify-center px-0",
					)
				}
			>
				{({ isActive }) => (
					<>
						{isActive ? (
							<motion.span
								layoutId="nav-active"
								aria-hidden
								className="absolute top-2 bottom-2 -left-px w-0.5 rounded-full bg-sec"
								transition={{ type: "spring", stiffness: 520, damping: 38 }}
							/>
						) : null}
						<SectionChip
							id={item.section}
							size="sm"
							className={cn(
								"transition-colors group-hover/link:border-sec-line",
								!isActive && "border-transparent",
							)}
						/>
						{collapsed ? null : <span className="truncate">{item.label}</span>}
					</>
				)}
			</NavLink>
		</Tooltip>
	);
}

/** The running control plane version (`system.version`), so support requests can name it. */
function VersionLabel() {
	const trpc = useTRPC();
	const can = useCan();
	const version = useQuery({
		...trpc.system.version.queryOptions(),
		staleTime: Number.POSITIVE_INFINITY,
	});
	// Only people who may open Settings > Updates are told; the cached release is verified on the server.
	const update = useQuery({
		...trpc.updates.badge.queryOptions(),
		enabled: can("platform:read"),
		staleTime: 5 * 60_000,
	});
	if (!version.data) return null;
	return (
		<p
			className="mt-1 flex items-center gap-1.5 px-2 text-[10.5px] text-muted tabular-nums"
			title="Berth version"
		>
			v{version.data.version}
			{update.data ? (
				<NavLink
					to="/settings/updates"
					className="rounded-full bg-accent-soft px-1.5 py-px text-accent"
					title={`Version ${update.data.version} is available`}
				>
					{update.data.critical ? "update required" : "update"}
				</NavLink>
			) : null}
		</p>
	);
}

export interface SidebarContentProps {
	collapsed: boolean;
	onToggle?: () => void;
	onNavigate?: () => void;
}

/** Shared by the desktop rail and the mobile drawer. */
export function SidebarContent({ collapsed, onToggle, onNavigate }: SidebarContentProps) {
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className={cn("flex h-12 shrink-0 items-center", collapsed ? "justify-center" : "px-4")}>
				<BrandedWordmark compact={collapsed} />
			</div>
			<nav aria-label="Primary" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{NAV_GROUPS.map((group) => (
					<div key={group.label} data-tone={group.tone} className="mt-4 first:mt-2">
						{collapsed ? (
							<div aria-hidden className="mx-3 mb-2 h-px bg-sec-line" />
						) : (
							<p className="flex items-center gap-2 px-2 pb-1.5 text-[10.5px] font-medium tracking-[0.14em] text-sec-fg uppercase">
								<span aria-hidden className="h-px w-3 bg-sec-line" />
								{group.label}
							</p>
						)}
						<ul className="flex flex-col gap-0.5">
							{group.items.map((item) => (
								<li key={item.id}>
									<SidebarLink item={item} collapsed={collapsed} onNavigate={onNavigate} />
								</li>
							))}
						</ul>
					</div>
				))}
			</nav>
			<div className="shrink-0 border-t p-2">
				<div className="flex flex-col gap-0.5">
					<SidebarLink item={HELP_ITEM} collapsed={collapsed} onNavigate={onNavigate} />
					<SidebarLink item={SETTINGS_ITEM} collapsed={collapsed} onNavigate={onNavigate} />
				</div>
				{onToggle ? (
					<div className={cn("mt-1 flex", collapsed ? "justify-center" : "justify-end")}>
						<IconButton
							label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
							shortcut={"\u2318B"}
							aria-expanded={!collapsed}
							onClick={onToggle}
							icon={<SidebarSimple />}
							size="sm"
						/>
					</div>
				) : null}
				{collapsed ? null : <VersionLabel />}
			</div>
		</div>
	);
}

/** Desktop rail. Hidden below `lg`, where the drawer in the topbar takes over. */
export function Sidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
	return (
		<aside
			className={cn(
				"fixed inset-y-0 left-0 z-30 hidden border-r bg-bg lg:block",
				collapsed ? "w-[var(--sidebar-w-collapsed)]" : "w-[var(--sidebar-w)]",
			)}
		>
			<SidebarContent collapsed={collapsed} onToggle={onToggle} />
		</aside>
	);
}
