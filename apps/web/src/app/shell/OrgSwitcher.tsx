import { CaretUpDown, Check, EnvelopeSimple } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useMe } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";

/** Deterministic tile colour from the name: neutral steps only, no extra hues. */
function OrgTile({ name, className }: { name: string; className?: string }) {
	return (
		<span
			aria-hidden
			className={cn(
				"grid size-5 shrink-0 place-items-center rounded-md border border-line-strong bg-surface-3 text-[10px] font-semibold text-fg uppercase",
				className,
			)}
		>
			{name.slice(0, 1)}
		</span>
	);
}

export function OrgSwitcher() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const me = useMe();
	const invitations = useQuery(trpc.me.pendingInvitations.queryOptions());

	const setActive = useMutation(
		trpc.me.setActiveOrg.mutationOptions({
			// Every cached query is scoped to the previous organization.
			onSuccess: () => queryClient.resetQueries(),
			onError: (error) =>
				toast.error("Could not switch organization", { description: apiError(error).message }),
		}),
	);

	if (me.isPending) return <Skeleton className="h-7 w-32" />;

	if (me.isError) {
		return (
			<span className="px-2 text-[13px] text-faint" title={apiError(me.error).message}>
				Organization unavailable
			</span>
		);
	}

	const { org, orgs, permissions } = me.data;
	const pending = invitations.data ?? [];

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				className="group flex h-8 max-w-[14rem] items-center gap-2 rounded-md px-2 text-[13px] font-medium text-fg outline-none transition-[background-color,transform] hover:bg-white/[0.06] focus-visible:ring-2 focus-visible:ring-accent active:scale-[0.98]"
				aria-label="Switch organization"
			>
				<OrgTile name={org?.name ?? "?"} />
				<span className="truncate">{org?.name ?? "No organization"}</span>
				<CaretUpDown aria-hidden className="size-3.5 shrink-0 text-faint" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-72">
				{org ? (
					<div className="px-2 py-2">
						<p className="truncate text-[13px] font-medium text-fg">{org.name}</p>
						<p className="mt-1 flex items-center gap-2 text-xs text-muted">
							<Badge tone="accent" size="sm">
								{org.role}
							</Badge>
							<span className="num">{permissions.length} permissions</span>
						</p>
					</div>
				) : null}
				<DropdownMenuSeparator />
				<DropdownMenuLabel>Organizations</DropdownMenuLabel>
				{orgs.length === 0 ? (
					<p className="px-2 py-3 text-xs text-muted">
						You are not a member of any organization yet.
					</p>
				) : (
					orgs.map((o) => (
						<DropdownMenuItem
							key={o.id}
							icon={<OrgTile name={o.name} className="size-4 text-[9px]" />}
							disabled={setActive.isPending}
							onSelect={() => {
								if (o.id !== org?.id) setActive.mutate({ orgId: o.id });
							}}
						>
							<span className="flex items-center justify-between gap-2">
								<span className="truncate">{o.name}</span>
								<span className="flex shrink-0 items-center gap-2 text-xs text-faint">
									{o.role}
									{o.id === org?.id ? (
										<Check weight="bold" className="size-3.5 text-accent" />
									) : null}
								</span>
							</span>
						</DropdownMenuItem>
					))
				)}
				{pending.length > 0 ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel>Invitations</DropdownMenuLabel>
						{pending.map((inv) => (
							<DropdownMenuItem
								key={inv.invitationId}
								icon={<EnvelopeSimple />}
								onSelect={() => void navigate(`/invite/${inv.invitationId}`)}
							>
								<span className="flex items-center justify-between gap-2">
									<span className="truncate">{inv.organizationName}</span>
									<span className="shrink-0 text-xs text-faint">{inv.role}</span>
								</span>
							</DropdownMenuItem>
						))}
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
