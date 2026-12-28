import { useState } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { ErrorState } from "@/ui/error-state";
import { LogoMark } from "@/ui/wordmark";
import { type AuthStatus, useAuthSession } from "./session";

export type GuardDecision =
	| { kind: "wait" }
	| { kind: "allow" }
	| { kind: "error" }
	| { kind: "redirect"; to: string };

const NEXT_BASE = "https://berth.invalid";

/**
 * Only same-origin absolute paths are accepted as a post-login destination (open-redirect guard): no control
 * character (a TAB in `/\t/host` is dropped by browsers, leaving `//host`), no backslash, and nothing that resolves
 * to another origin or to `//host` once dot segments are removed.
 */
export function safeNext(next: string | null | undefined, fallback = "/"): string {
	if (
		!next?.startsWith("/") ||
		[...next].some((ch) => ch === "\\" || ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)
	) {
		return fallback;
	}
	const resolved = new URL(next, NEXT_BASE);
	if (resolved.origin !== NEXT_BASE || resolved.pathname.startsWith("//")) return fallback;
	if (next.startsWith("/sign-in")) return fallback;
	return next;
}

export function resolveGuard(status: AuthStatus, pathname: string, search: string): GuardDecision {
	switch (status) {
		case "loading":
			return { kind: "wait" };
		case "authenticated":
			return { kind: "allow" };
		case "error":
			return { kind: "error" };
		case "unauthenticated": {
			const here = `${pathname}${search}`;
			const next = here === "/" ? "" : `?next=${encodeURIComponent(here)}`;
			return { kind: "redirect", to: `/sign-in${next}` };
		}
	}
}

/**
 * True once the first session check has finished. Later background refetches (after sign-in,
 * switching organization) must not unmount the page, so only the initial load may block.
 */
function useInitialCheckDone(status: AuthStatus): boolean {
	const [done, setDone] = useState(status !== "loading");
	if (!done && status !== "loading") setDone(true);
	return done;
}

export function BootScreen() {
	return (
		<div
			className="grid min-h-[100dvh] place-items-center bg-bg"
			role="status"
			aria-label="Loading session"
		>
			<LogoMark className="size-8 animate-pulse" />
		</div>
	);
}

/** Layout route: renders its children only for an authenticated session. */
export function RequireAuth() {
	const { status, refetch } = useAuthSession();
	const location = useLocation();
	const checked = useInitialCheckDone(status);
	const decision = resolveGuard(status, location.pathname, location.search);

	if (!checked) return <BootScreen />;
	if (decision.kind === "wait") return <Outlet />;
	if (decision.kind === "redirect") return <Navigate to={decision.to} replace />;
	if (decision.kind === "error") {
		return (
			<div className="grid min-h-[100dvh] place-items-center bg-bg p-6">
				<ErrorState
					className="w-full max-w-md"
					title="Could not reach the control plane"
					description="Your session could not be checked. The API may be restarting."
					onRetry={() => void refetch()}
				/>
			</div>
		);
	}
	return <Outlet />;
}

/** Layout route for sign-in: bounces an already signed-in user to where they were going. */
export function RedirectIfAuthenticated() {
	const { status } = useAuthSession();
	const checked = useInitialCheckDone(status);
	const params = new URLSearchParams(useLocation().search);
	if (!checked) return <BootScreen />;
	if (status === "authenticated") return <Navigate to={safeNext(params.get("next"))} replace />;
	return <Outlet />;
}
