import { motion } from "motion/react";
import { useCallback, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { NewChooserProvider } from "@/features/new/NewChooser";
import { cn } from "@/lib/cn";
import { CommandPalette, useCommandPaletteHotkey } from "@/ui/command-palette";
import { Sheet, SheetContent } from "@/ui/sheet";
import { Sidebar, SidebarContent } from "./Sidebar";
import { Topbar } from "./Topbar";
import { UpdateBanner } from "./UpdateBanner";
import { useCommands } from "./useCommands";
import { useSidebar } from "./useSidebar";

function ShellBody() {
	const { collapsed, toggle } = useSidebar();
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [navOpen, setNavOpen] = useState(false);
	const location = useLocation();
	const commands = useCommands(toggle, paletteOpen);

	useCommandPaletteHotkey(useCallback(() => setPaletteOpen((o) => !o), []));

	return (
		<div className="min-h-[100dvh] bg-bg">
			<a
				href="#main"
				className="sr-only z-[90] rounded-md bg-accent px-3 py-1.5 text-accent-fg focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
			>
				Skip to content
			</a>
			<Sidebar collapsed={collapsed} onToggle={toggle} />
			<div
				className={cn(
					"flex min-h-[100dvh] flex-col",
					collapsed ? "lg:pl-[var(--sidebar-w-collapsed)]" : "lg:pl-[var(--sidebar-w)]",
				)}
			>
				<Topbar onOpenNav={() => setNavOpen(true)} onOpenPalette={() => setPaletteOpen(true)} />
				<UpdateBanner />
				<main
					id="main"
					tabIndex={-1}
					className="flex-1 px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8"
				>
					<motion.div
						key={location.pathname}
						initial={{ opacity: 0, y: 6 }}
						animate={{ opacity: 1, y: 0 }}
						transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
					>
						<Outlet />
					</motion.div>
				</main>
			</div>

			<Sheet open={navOpen} onOpenChange={setNavOpen}>
				<SheetContent side="left" title="Navigation" hideHeader width="w-[min(18rem,85vw)]">
					<SidebarContent collapsed={false} onNavigate={() => setNavOpen(false)} />
				</SheetContent>
			</Sheet>
			<CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />
		</div>
	);
}

export function AppShell() {
	return (
		<NewChooserProvider>
			<ShellBody />
		</NewChooserProvider>
	);
}
