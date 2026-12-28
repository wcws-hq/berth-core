import { Broadcast, MagnifyingGlass } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useParams } from "react-router";
import { BrandedWordmark } from "@/features/branding/BrandedWordmark";
import { safeFooterLinks, showPoweredBy } from "@/features/branding/branding-model";
import { useBranding } from "@/features/branding/use-branding";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { LogoMark } from "@/ui/wordmark";
import { StatusView } from "./StatusView";
import { feedUrl, fetchPublicStatus, formatWhen } from "./uptime-model";

const REFRESH_MS = 60_000;

/**
 * `/status/:slug`: a published status page for anyone. No session, no app shell, no tRPC calls beyond the public
 * branding. An unknown, unpublished or invalid address all read as "not found".
 */
export function PublicStatusPage() {
	const { slug = "" } = useParams();
	const branding = useBranding();
	const links = safeFooterLinks(branding.footerLinks);
	const query = useQuery({
		queryKey: ["public-status", slug],
		queryFn: ({ signal }) => fetchPublicStatus(slug, signal),
		refetchInterval: REFRESH_MS,
		staleTime: 30_000,
	});
	const view = query.data?.kind === "ok" ? query.data.view : null;

	useEffect(() => {
		if (view === null) return;
		const previous = document.title;
		document.title = `${view.title} status`;
		return () => {
			document.title = previous;
		};
	}, [view]);

	return (
		<div className="flex min-h-[100dvh] flex-col bg-bg">
			<header className="border-b">
				<div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-4 px-5 py-4">
					<BrandedWordmark />
					{view ? (
						<div className="flex items-center gap-1">
							<Button asChild variant="ghost" size="sm">
								<a href={feedUrl("", encodeURIComponent(slug), "atom")}>Atom</a>
							</Button>
							<Button asChild variant="ghost" size="sm">
								<a href={feedUrl("", encodeURIComponent(slug), "json")}>JSON feed</a>
							</Button>
						</div>
					) : null}
				</div>
			</header>
			<main className="mx-auto w-full max-w-3xl flex-1 px-5 py-8 sm:py-10">
				{query.isPending ? (
					<div
						className="flex flex-col gap-6"
						role="status"
						aria-busy="true"
						aria-label="Loading status"
					>
						<Skeleton className="h-8 w-56" />
						<Skeleton className="h-16 w-full" />
						<Skeleton className="h-40 w-full" />
					</div>
				) : query.isError ? (
					<ErrorState
						title="The status page could not be loaded"
						description="Try again in a moment."
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : view === null ? (
					<EmptyState
						icon={MagnifyingGlass}
						title="Status page not found"
						description="This address does not point to a published status page. Check the link, or ask whoever sent it."
					/>
				) : (
					<StatusView view={view} />
				)}
			</main>
			<footer className="border-t">
				<div className="num mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-4 gap-y-1 px-5 py-4 text-[11px] text-faint">
					{view ? (
						<span className="inline-flex items-center gap-1.5">
							<Broadcast aria-hidden className="size-3.5" />
							Updated {formatWhen(view.generatedAt)}
						</span>
					) : null}
					{links.map((l) => (
						<a
							key={`${l.label}|${l.url}`}
							href={l.url}
							target="_blank"
							rel="noopener noreferrer"
							className="text-muted underline-offset-4 hover:underline"
						>
							{l.label}
						</a>
					))}
					{showPoweredBy(branding) ? (
						<span className="inline-flex items-center gap-1.5">
							<LogoMark className="size-4 rounded-[5px]" />
							Powered by Berth
						</span>
					) : null}
				</div>
			</footer>
		</div>
	);
}
