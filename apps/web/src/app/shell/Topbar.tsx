import { List, MagnifyingGlass } from "@phosphor-icons/react";
import { useMatches } from "react-router";
import { Breadcrumbs, type Crumb } from "@/ui/breadcrumbs";
import { IconButton } from "@/ui/icon-button";
import { Kbd } from "@/ui/kbd";
import { isRouteHandle } from "../route-handle";
import { OrgSwitcher } from "./OrgSwitcher";
import { UserMenu } from "./UserMenu";

export interface TopbarProps {
	onOpenNav: () => void;
	onOpenPalette: () => void;
}

/** Crumbs come from the route handles, so a data page only has to declare `handle.crumb`. */
function useCrumbs(): Crumb[] {
	const matches = useMatches();
	const out: Crumb[] = [];
	for (const m of matches) {
		if (isRouteHandle(m.handle) && m.handle.crumb)
			out.push({ label: m.handle.crumb, to: m.pathname });
	}
	return out;
}

export function Topbar({ onOpenNav, onOpenPalette }: TopbarProps) {
	const crumbs = useCrumbs();
	return (
		<header className="glass sticky top-0 z-20 flex h-[var(--topbar-h)] items-center gap-2 border-b px-3 sm:px-5">
			<IconButton
				label="Open navigation"
				icon={<List />}
				className="lg:hidden"
				onClick={onOpenNav}
			/>
			<OrgSwitcher />
			{crumbs.length > 0 ? (
				<>
					<span aria-hidden className="text-faint max-sm:hidden">
						/
					</span>
					<Breadcrumbs items={crumbs} className="max-sm:hidden" />
				</>
			) : null}
			<div className="ml-auto flex items-center gap-2">
				<button
					type="button"
					onClick={onOpenPalette}
					aria-label="Open command palette"
					className="group hidden h-8 w-56 items-center gap-2 rounded-md border border-line-strong bg-surface-1 px-2.5 text-[13px] text-faint transition-[border-color,transform] hover:border-white/25 focus-ring active:scale-[0.99] sm:flex"
				>
					<MagnifyingGlass aria-hidden className="size-4" />
					<span className="flex-1 text-left">Search</span>
					<span className="flex items-center gap-1">
						<Kbd>{"\u2318"}</Kbd>
						<Kbd>K</Kbd>
					</span>
				</button>
				<IconButton
					label="Search"
					shortcut={"\u2318K"}
					icon={<MagnifyingGlass />}
					className="sm:hidden"
					onClick={onOpenPalette}
				/>
				<UserMenu />
			</div>
		</header>
	);
}
