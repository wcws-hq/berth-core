import { Gear, SignOut, UserCircle } from "@phosphor-icons/react";
import { useNavigate } from "react-router";
import { authClient } from "@/auth/client";
import { useAuthSession } from "@/auth/session";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { toast } from "@/ui/toast";

function initials(name: string | undefined, email: string | undefined): string {
	const source = (name?.trim() || email || "?").split(/[\s@.]+/).filter(Boolean);
	return ((source[0]?.[0] ?? "?") + (source[1]?.[0] ?? "")).toUpperCase();
}

export function UserMenu() {
	const { user } = useAuthSession();
	const navigate = useNavigate();

	async function signOut() {
		try {
			const res = await authClient.signOut();
			if (res.error) {
				toast.error("Could not sign out", { description: res.error.message });
				return;
			}
			void navigate("/sign-in", { replace: true });
		} catch {
			toast.error("Could not sign out", { description: "The control plane is unreachable." });
		}
	}

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label="Account menu"
				className="grid size-8 place-items-center rounded-full border border-line-strong bg-surface-2 text-[11px] font-semibold text-fg outline-none transition-[border-color,transform] hover:border-white/30 focus-visible:ring-2 focus-visible:ring-accent active:scale-95"
			>
				{initials(user?.name, user?.email)}
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-60">
				<div className="px-2 py-2">
					<p className="truncate text-[13px] font-medium text-fg">{user?.name || "Account"}</p>
					<p className="num truncate text-xs text-muted">{user?.email}</p>
				</div>
				<DropdownMenuSeparator />
				<DropdownMenuLabel>Account</DropdownMenuLabel>
				<DropdownMenuItem icon={<UserCircle />} onSelect={() => void navigate("/settings")}>
					Profile and security
				</DropdownMenuItem>
				<DropdownMenuItem icon={<Gear />} onSelect={() => void navigate("/settings")}>
					Settings
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem icon={<SignOut />} onSelect={() => void signOut()}>
					Sign out
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
