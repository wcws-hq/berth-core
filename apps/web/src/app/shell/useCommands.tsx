import {
	Database,
	GitBranch,
	Package,
	SidebarSimple,
	SignOut,
	Swatches,
} from "@phosphor-icons/react";
import { useMemo } from "react";
import { useNavigate } from "react-router";
import { authClient } from "@/auth/client";
import { buildHelpCommands } from "@/features/help/help-commands";
import { usePaletteGuides } from "@/features/help/use-palette-guides";
import { newPath } from "@/features/new/new-paths";
import type { Command } from "@/ui/command-palette-model";
import { SectionChip } from "@/ui/section-chip";
import { toast } from "@/ui/toast";
import { ALL_NAV_ITEMS } from "../nav";

/** Everything the palette can do: jump to any section, plus global actions and every help guide. */
export function useCommands(toggleSidebar: () => void, paletteOpen: boolean): Command[] {
	const navigate = useNavigate();
	const guides = usePaletteGuides(paletteOpen);
	return useMemo(() => {
		const go: Command[] = ALL_NAV_ITEMS.map((item) => {
			return {
				id: `go:${item.id}`,
				label: item.label,
				group: "Go to",
				icon: <SectionChip id={item.section} size="sm" />,
				keywords: item.keywords,
				hint: item.path,
				perform: () => void navigate(item.path),
			};
		});
		const actions: Command[] = [
			{
				id: "action:new-git",
				label: "New app from a Git repository",
				group: "Actions",
				icon: <GitBranch aria-hidden />,
				keywords: ["create", "deploy", "github", "repository"],
				perform: () => void navigate(newPath("git")),
			},
			{
				id: "action:new-image",
				label: "New app from a Docker image",
				group: "Actions",
				icon: <Package aria-hidden />,
				keywords: ["create", "deploy", "container"],
				perform: () => void navigate(newPath("image")),
			},
			{
				id: "action:new-database",
				label: "New database",
				group: "Actions",
				icon: <Database aria-hidden />,
				keywords: ["create", "postgres", "mysql", "mongo", "redis"],
				perform: () => void navigate(newPath("database")),
			},
			{
				id: "action:toggle-sidebar",
				label: "Toggle sidebar",
				group: "Actions",
				icon: <SidebarSimple aria-hidden />,
				keywords: ["collapse", "expand", "navigation"],
				shortcut: "\u2318B",
				perform: toggleSidebar,
			},
			{
				id: "action:sign-out",
				label: "Sign out",
				group: "Actions",
				icon: <SignOut aria-hidden />,
				keywords: ["log out", "logout"],
				perform: () => {
					authClient
						.signOut()
						.then((res) => {
							if (res.error) toast.error("Could not sign out", { description: res.error.message });
							else void navigate("/sign-in", { replace: true });
						})
						.catch(() =>
							toast.error("Could not sign out", {
								description: "The control plane is unreachable.",
							}),
						);
				},
			},
		];
		if (import.meta.env.DEV) {
			actions.push({
				id: "action:design",
				label: "Open design system",
				group: "Actions",
				icon: <Swatches aria-hidden />,
				keywords: ["components", "storybook", "ui kit"],
				hint: "/_design",
				perform: () => void navigate("/_design"),
			});
		}
		const help = buildHelpCommands(guides, (route) => void navigate(route));
		return [...go, ...actions, ...help];
	}, [navigate, toggleSidebar, guides]);
}
