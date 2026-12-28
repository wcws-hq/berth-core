import { Outlet } from "react-router";
import { BrandedWordmark } from "@/features/branding/BrandedWordmark";
import { safeFooterLinks, showPoweredBy } from "@/features/branding/branding-model";
import { useBranding } from "@/features/branding/use-branding";
import { AuthAside } from "./AuthAside";

/** Split screen: the form on the left, product context on the right (stacked on small screens). */
export function AuthLayout() {
	const branding = useBranding();
	const links = safeFooterLinks(branding.footerLinks);
	return (
		<div className="grid min-h-[100dvh] bg-bg lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
			<main className="flex min-h-[100dvh] flex-col px-6 py-8 sm:px-10 lg:px-14">
				<header>
					<BrandedWordmark />
				</header>
				<div className="mx-auto flex w-full max-w-[22.5rem] flex-1 flex-col justify-center py-12">
					<Outlet />
				</div>
				<footer className="num flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-faint">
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
						<span>Powered by Berth. Self-hosted, your data stays on your infrastructure.</span>
					) : null}
				</footer>
			</main>
			<AuthAside />
		</div>
	);
}
