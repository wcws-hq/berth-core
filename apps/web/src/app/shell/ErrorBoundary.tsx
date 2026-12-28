import { Component, type ReactNode, useEffect, useState } from "react";
import { isRouteErrorResponse, Link, useRouteError } from "react-router";
import { isStaleAssetError, reloadForNewVersion } from "@/app/stale-assets";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { NotFoundState } from "./NotFound";

/** Router-level boundary: catches render errors, loader failures and thrown responses. */
export function RouteErrorBoundary() {
	const error = useRouteError();
	const stale = isStaleAssetError(error);
	const [reloading, setReloading] = useState(false);
	// A tab left open across an upgrade asks for page files the new build no longer has. Reload once to get them.
	useEffect(() => {
		if (stale) setReloading(reloadForNewVersion());
	}, [stale]);
	if (isRouteErrorResponse(error) && error.status === 404) return <NotFoundState />;
	if (stale && reloading) {
		return (
			<div className="grid min-h-[100dvh] place-items-center bg-bg p-6 text-[13px] text-muted">
				Berth was updated. Loading the new version.
			</div>
		);
	}
	return (
		<div className="grid min-h-[100dvh] place-items-center bg-bg p-6">
			<ErrorState
				className="w-full max-w-lg"
				title={stale ? "Berth was updated" : "This page crashed"}
				description={
					stale
						? "This tab was opened on an older version. Reload to get the new one."
						: "The error was contained to this view. Reloading usually clears it."
				}
				error={isRouteErrorResponse(error) ? `${error.status} ${error.statusText}` : error}
				onRetry={() => window.location.reload()}
				actions={
					<Button asChild variant="ghost">
						<Link to="/">Go to dashboard</Link>
					</Button>
				}
			/>
		</div>
	);
}

/** Last line of defence for failures outside the router (providers, router construction). */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
	override state: { error: unknown } = { error: null };

	static getDerivedStateFromError(error: unknown) {
		return { error: error ?? new Error("Unknown error") };
	}

	override render() {
		if (this.state.error === null) return this.props.children;
		return (
			<div className="grid min-h-[100dvh] place-items-center bg-bg p-6">
				<ErrorState
					className="w-full max-w-lg"
					title="Berth failed to start"
					description="An unexpected error stopped the interface from rendering."
					error={this.state.error}
					onRetry={() => window.location.reload()}
				/>
			</div>
		);
	}
}
