import { ArrowCircleUp, X } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink, useLocation } from "react-router";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { IconButton } from "@/ui/icon-button";

/** The version the person last dismissed. A newer release shows the banner again. */
export const UPDATE_DISMISSED_KEY = "berth:update-banner-dismissed";

function readDismissed(): string | null {
	try {
		return window.localStorage.getItem(UPDATE_DISMISSED_KEY);
	} catch {
		return null;
	}
}

/**
 * A bar across the top of every page when a newer signed release is known. Only people who may open
 * Settings > Updates see it. A normal update can be dismissed until the next version; a required one cannot.
 */
export function UpdateBanner() {
	const trpc = useTRPC();
	const can = useCan();
	const { pathname } = useLocation();
	const [dismissed, setDismissed] = useState(readDismissed);
	const update = useQuery({
		...trpc.updates.badge.queryOptions(),
		enabled: can("platform:read"),
		staleTime: 5 * 60_000,
		refetchInterval: 30 * 60_000,
		refetchOnWindowFocus: true,
	});
	const release = update.data;
	if (!release || pathname.startsWith("/settings/updates")) return null;
	if (!release.critical && dismissed === release.version) return null;

	const dismiss = () => {
		try {
			window.localStorage.setItem(UPDATE_DISMISSED_KEY, release.version);
		} catch {
			// Storage can be blocked; the banner then simply returns on the next visit.
		}
		setDismissed(release.version);
	};

	return (
		<div
			role="status"
			className={cn(
				"flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-sm text-fg sm:px-6 lg:px-8",
				release.critical ? "border-danger/40 bg-danger-soft" : "border-accent-line bg-accent-soft",
			)}
		>
			<ArrowCircleUp size={18} weight="fill" className="shrink-0 text-accent" aria-hidden="true" />
			<span className="min-w-0 flex-1">
				{release.critical
					? `Berth ${release.version} is a required update.`
					: `Berth ${release.version} is available.`}
			</span>
			<NavLink
				to="/settings/updates"
				className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg"
			>
				Review and update
			</NavLink>
			{release.critical ? null : (
				<IconButton
					label="Dismiss until the next version"
					size="sm"
					icon={<X size={14} />}
					onClick={dismiss}
				/>
			)}
		</div>
	);
}
