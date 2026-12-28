import { GitBranch, MagnifyingGlass } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	BranchItems,
	type ListedRepository,
	RepositoryList,
} from "@/features/integrations/git-lists";
import { canBrowse, repositoryPath } from "@/features/integrations/git-model";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/dialog";
import { useDrainPages } from "./hooks";

const NO_REPOSITORIES =
	"No repositories visible. For a GitHub App, check which repositories the app was installed on.";

/** True when the chosen provider exists and has a listing API (everything except generic). */
function useCanBrowse(providerId: string): boolean {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("gitProvider:read") && providerId !== "";
	const query = useInfiniteQuery(
		trpc.gitProvider.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(query);
	const provider = query.data?.pages.flatMap((p) => p.items).find((p) => p.id === providerId);
	return allowed && provider !== undefined && canBrowse(provider.kind);
}

/**
 * "Browse repositories" beside the Repository URL field. Hidden unless the selected provider can
 * list repositories. The dialog belongs to one provider, so choosing another closes it.
 */
export function BrowseRepositories({
	providerId,
	disabled,
	onPick,
}: {
	providerId: string;
	disabled?: boolean;
	onPick: (repository: ListedRepository) => void;
}) {
	const browsable = useCanBrowse(providerId);
	const [openFor, setOpenFor] = useState<string | null>(null);
	if (!browsable) return null;
	return (
		<Dialog
			open={openFor === providerId}
			onOpenChange={(open) => setOpenFor(open ? providerId : null)}
		>
			<DialogTrigger asChild>
				<Button disabled={disabled} leadingIcon={<MagnifyingGlass className="size-4" />}>
					Browse repositories
				</Button>
			</DialogTrigger>
			<DialogContent
				size="lg"
				title="Choose a repository"
				description="Repositories this provider can see."
			>
				<RepositoryList
					providerId={providerId}
					emptyDescription={NO_REPOSITORIES}
					onSelect={(repository) => {
						onPick(repository);
						setOpenFor(null);
					}}
				/>
			</DialogContent>
		</Dialog>
	);
}

/**
 * "Browse branches" beside the ref field. Enabled when the provider can list and the repository
 * URL has an owner/name path. Tags and commits stay typeable.
 */
export function BrowseBranches({
	providerId,
	repoUrl,
	disabled,
	onPick,
}: {
	providerId: string;
	repoUrl: string;
	disabled?: boolean;
	onPick: (branch: string) => void;
}) {
	const browsable = useCanBrowse(providerId);
	const [openFor, setOpenFor] = useState<string | null>(null);
	const repository = repositoryPath(repoUrl);
	const ready = browsable && repository !== null;
	return (
		<Dialog
			open={ready && openFor === providerId}
			onOpenChange={(open) => setOpenFor(open ? providerId : null)}
		>
			<DialogTrigger asChild>
				<Button disabled={disabled || !ready} leadingIcon={<GitBranch className="size-4" />}>
					Browse branches
				</Button>
			</DialogTrigger>
			<DialogContent size="lg" title="Choose a branch" description={repository ?? undefined}>
				{repository ? (
					<BranchItems
						providerId={providerId}
						repository={repository}
						onSelect={(branch) => {
							onPick(branch);
							setOpenFor(null);
						}}
					/>
				) : null}
			</DialogContent>
		</Dialog>
	);
}
