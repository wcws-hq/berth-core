import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "@/lib/trpc";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import type { RepoChoice } from "./guided-model";

/**
 * The branch to deploy. With a connected provider it is a picker of the repository's branches, the default
 * branch first. A public repository typed in by address, or a provider that cannot list, gets a plain field.
 */
export function BranchField({
	repo,
	value,
	onChange,
	error,
	disabled,
}: {
	repo: RepoChoice;
	value: string;
	onChange: (branch: string) => void;
	error: string | undefined;
	disabled?: boolean;
}) {
	const trpc = useTRPC();
	const branches = useQuery(
		trpc.gitProvider.branches.queryOptions(
			{ id: repo.providerId, repository: repo.fullName, limit: 100 },
			{ enabled: repo.providerId !== "" },
		),
	);
	const names = branches.data?.items.map((b) => b.name) ?? [];
	const options = [
		...(repo.defaultBranch ? [repo.defaultBranch] : []),
		...names.filter((n) => n !== repo.defaultBranch),
	];
	const pick = repo.providerId !== "" && options.length > 0;
	return (
		<Field
			label="Branch"
			error={error ?? null}
			helper={
				pick ? "Every push to this branch can deploy." : "The branch to build, for example main."
			}
		>
			{pick ? (
				<Select
					value={options.includes(value) ? value : ""}
					disabled={disabled}
					placeholder="Choose a branch"
					options={options.map((n) => ({
						value: n,
						label: n,
						hint: n === repo.defaultBranch ? "default" : undefined,
					}))}
					onValueChange={onChange}
				/>
			) : (
				<Input
					mono
					value={value}
					disabled={disabled}
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					placeholder="main"
					onChange={(e) => onChange(e.target.value)}
				/>
			)}
		</Field>
	);
}
