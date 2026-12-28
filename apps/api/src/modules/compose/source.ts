import type { ComposeGitSource } from "@wcws/db";
import { AppError, GitSourceSchema } from "@wcws/shared";
import { MAX_COMPOSE_BYTES, MAX_DOTENV_BYTES } from "@wcws/templates";
import { z } from "zod";
import type { OrgContext } from "../../trpc";
import { fetchRepositoryFile } from "../gitProvider/providers";
import { resolveGitToken } from "../gitProvider/service";

const Id = z.string().min(1).max(64);

/** Branch, tag or commit: nothing that could be read as an option or alter an API path. */
const GitRef = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[A-Za-z0-9_][A-Za-z0-9._/@+-]*$/, "must be a branch, tag or commit")
	.refine(
		(r) => !r.includes("..") && !r.includes("//") && !r.endsWith("/") && !r.endsWith(".lock"),
		"must be a branch, tag or commit",
	);

const ComposePath = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[A-Za-z0-9_.@+~ /-]+$/, "letters, digits and . _ - / only")
	.refine(
		(p) => !p.startsWith("/") && p.split("/").every((s) => s !== "" && s !== "." && s !== ".."),
		"must be a relative path inside the repository",
	);

const Yaml = z.string().min(1).max(MAX_COMPOSE_BYTES);

/** Where a new stack reads its compose file from. */
export const ComposeSourceInput = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("paste"), yaml: Yaml }),
	z.object({
		kind: z.literal("git"),
		gitProviderId: Id,
		repoUrl: GitSourceSchema.shape.repoUrl,
		ref: GitRef.default("main"),
		composePath: ComposePath.default("docker-compose.yml"),
	}),
]);
export type ComposeSourceInput = z.infer<typeof ComposeSourceInput>;

/** Changes to the source of an existing stack: the kind and the repository itself cannot change. */
export const ComposeSourceUpdate = z.object({
	yaml: Yaml.optional(),
	ref: GitRef.optional(),
	composePath: ComposePath.optional(),
});
export type ComposeSourceUpdate = z.infer<typeof ComposeSourceUpdate>;

export const EnvTextInput = z.string().max(MAX_DOTENV_BYTES);

/** The compose file text and, for git sources, where it came from. */
export type ResolvedSource = {
	kind: "paste" | "git";
	yaml: string;
	git: ComposeGitSource | null;
};

/** `owner/name` of a repository URL, without `.git`. */
function repositoryPath(repoUrl: string): string {
	return new URL(repoUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
}

/**
 * Reads the compose file. A git source goes through the provider API with the provider's own token, which
 * is only released when the repository is on the provider's host. Nothing is cloned and nothing is built.
 */
export async function readSource(
	ctx: Pick<OrgContext, "deps" | "org">,
	source: ComposeSourceInput,
): Promise<ResolvedSource> {
	if (source.kind === "paste") return { kind: "paste", yaml: source.yaml, git: null };
	const creds = await resolveGitToken(
		ctx.deps.db,
		ctx.deps.keyring,
		source.gitProviderId,
		ctx.org.orgId,
		source.repoUrl,
	);
	let yaml: string;
	try {
		yaml = await fetchRepositoryFile(
			creds,
			repositoryPath(source.repoUrl),
			source.ref,
			source.composePath,
		);
	} catch (e) {
		if (e instanceof AppError && e.code === "NOT_FOUND") {
			throw new AppError(
				"NOT_FOUND",
				`${source.composePath} was not found on ${source.ref} in the repository.`,
			);
		}
		throw e;
	}
	if (new TextEncoder().encode(yaml).length > MAX_COMPOSE_BYTES) {
		throw new AppError("BAD_REQUEST", "The compose file in the repository is larger than 256 KiB.");
	}
	return {
		kind: "git",
		yaml,
		git: {
			gitProviderId: source.gitProviderId,
			repoUrl: source.repoUrl,
			ref: source.ref,
			composePath: source.composePath,
		},
	};
}

/** The source of an existing stack with the requested changes applied; never changes the kind. */
export function updatedSource(
	stack: { sourceKind: string; yaml: string; git: ComposeGitSource | null },
	change: ComposeSourceUpdate | undefined,
): ComposeSourceInput {
	if (stack.sourceKind === "git" && stack.git) {
		if (change?.yaml !== undefined) {
			throw new AppError(
				"BAD_REQUEST",
				"This stack reads its compose file from git; change the file in the repository.",
			);
		}
		return {
			kind: "git",
			gitProviderId: stack.git.gitProviderId,
			repoUrl: stack.git.repoUrl,
			ref: change?.ref ?? stack.git.ref,
			composePath: change?.composePath ?? stack.git.composePath,
		};
	}
	if (change?.ref !== undefined || change?.composePath !== undefined) {
		throw new AppError("BAD_REQUEST", "A pasted stack has no repository, ref or file path.");
	}
	return { kind: "paste", yaml: change?.yaml ?? stack.yaml };
}
