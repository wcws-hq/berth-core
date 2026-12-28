import { GitBranch } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { GitProviderDialog } from "@/features/integrations/GitProviderDialog";
import { RepositoryList } from "@/features/integrations/git-lists";
import { canBrowse, GIT_KIND_INFO, repositoryPath } from "@/features/integrations/git-model";
import { useCan } from "@/features/org/use-me";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import type { RepoChoice } from "./guided-model";

/** A public repository typed in by its address: `https://github.com/acme/shop`. */
function repoFromUrl(text: string): RepoChoice | null {
	const trimmed = text.trim();
	const fullName = repositoryPath(trimmed);
	if (!fullName) return null;
	const cloneUrl = trimmed.replace(/\/+$/, "").replace(/\.git$/, "");
	return { providerId: "", fullName, cloneUrl: `${cloneUrl}.git`, defaultBranch: null };
}

/**
 * Step one of the Git flow: the repositories of a connected provider, searchable, with a provider dropdown.
 * With no provider connected it leads to connecting GitHub; a public repository can also be typed in by address.
 */
export function RepoStep({ onPick }: { onPick: (repo: RepoChoice) => void }) {
	const trpc = useTRPC();
	const can = useCan();
	const [connecting, setConnecting] = useState(false);
	const [providerId, setProviderId] = useState("");
	const [url, setUrl] = useState("");
	const [urlError, setUrlError] = useState<string | null>(null);
	const allowed = can("gitProvider:read");
	const providers = useInfiniteQuery(
		trpc.gitProvider.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(providers);
	const browsable = useMemo(
		() => (providers.data?.pages.flatMap((p) => p.items) ?? []).filter((p) => canBrowse(p.kind)),
		[providers.data],
	);
	const loading = !can.loaded || (allowed && (providers.isPending || providers.hasNextPage));

	useEffect(() => {
		if (providerId === "" || !browsable.some((p) => p.id === providerId)) {
			const first = browsable[0];
			if (first) setProviderId(first.id);
		}
	}, [browsable, providerId]);

	function pickUrl() {
		const repo = repoFromUrl(url);
		if (!repo) {
			setUrlError("Paste the address of the repository, for example https://github.com/acme/shop.");
			return;
		}
		setUrlError(null);
		onPick(repo);
	}

	let body: ReactNode;
	if (loading) {
		body = <Skeleton className="h-64 w-full" />;
	} else if (browsable.length === 0) {
		body = (
			<EmptyState
				icon={GitBranch}
				title="Connect GitHub to see your repositories"
				description="Berth needs read access to list them and to build your code. It takes about a minute, and you choose which repositories to share."
				actions={
					can("gitProvider:create") ? (
						<Button variant="primary" onClick={() => setConnecting(true)}>
							Connect GitHub
						</Button>
					) : (
						<p className="text-xs text-faint">
							Ask an organization admin to connect a Git provider.
						</p>
					)
				}
			>
				<p className="text-xs text-muted">
					When GitHub sends you back, open New and choose App from a Git repository again.
				</p>
			</EmptyState>
		);
	} else {
		const current = browsable.find((p) => p.id === providerId) ?? browsable[0];
		body = (
			<div className="flex flex-col gap-4">
				{browsable.length > 1 ? (
					<Field label="Account" className="max-w-xs">
						<Select
							value={current?.id ?? ""}
							options={browsable.map((p) => ({
								value: p.id,
								label: p.name,
								hint: GIT_KIND_INFO[p.kind].label,
							}))}
							onValueChange={setProviderId}
						/>
					</Field>
				) : current ? (
					<p className="text-[13px] text-muted">
						Showing repositories of <span className="text-fg">{current.name}</span>.
					</p>
				) : null}
				{current ? (
					<RepositoryList
						key={current.id}
						providerId={current.id}
						emptyDescription="No repositories visible. For a GitHub App, check which repositories the app was installed on."
						onSelect={(r) =>
							onPick({
								providerId: current.id,
								fullName: r.fullName,
								cloneUrl: r.cloneUrl,
								defaultBranch: r.defaultBranch,
							})
						}
					/>
				) : null}
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-8">
			{body}
			<form
				className="flex max-w-xl flex-col gap-2 border-t pt-6"
				onSubmit={(e) => {
					e.preventDefault();
					pickUrl();
				}}
			>
				<Field
					label="Or use a public repository"
					error={urlError}
					helper="Paste its address. Nothing needs to be connected."
				>
					<div className="flex gap-2">
						<Input
							mono
							value={url}
							placeholder="https://github.com/acme/shop"
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							onChange={(e) => setUrl(e.target.value)}
						/>
						<Button type="submit" variant="outline" disabled={url.trim() === ""}>
							Continue
						</Button>
					</div>
				</Field>
			</form>
			<GitProviderDialog
				open={connecting}
				onOpenChange={setConnecting}
				onCreated={(id) => {
					setProviderId(id);
					setConnecting(false);
				}}
			/>
		</div>
	);
}
