import { sha256Hex } from "@wcws/crypto";
import { MAX_CHANGED_FILES } from "@wcws/shared";
import { z } from "zod";

type PushRef = { branch: string; commit: string | null };

/** Provider-neutral shape of the only two things a delivery can ask for. */
export type NormalizedEvent =
	| { kind: "push"; repoUrls: string[]; refs: PushRef[]; changedFiles: string[] | null }
	| {
			kind: "pullRequest";
			action: "deploy" | "remove";
			number: number;
			repoUrls: string[];
			baseBranch: string;
			headBranch: string;
			commit: string | null;
			/** False for pull requests from forks: untrusted code never gets a preview. */
			sameRepo: boolean;
	  }
	| { kind: "ignored"; reason: string };

export type ParsedDelivery =
	| { ok: true; event: NormalizedEvent; deliveryId: string }
	| { ok: false };

const ZERO_SHA = /^0+$/;
const DELIVERY_ID_RE = /^[A-Za-z0-9._:{}-]{1,128}$/;

const urlList = (...candidates: (string | null | undefined)[]): string[] =>
	candidates.filter((c): c is string => typeof c === "string" && c.length > 0);

const githubRepository = z.object({
	clone_url: z.string().optional(),
	html_url: z.string().optional(),
	full_name: z.string().optional(),
});

const MAX_FILE_PATH_CHARS = 1024;
/** Providers truncate the commit list of a large push (GitHub sends at most 20), so a long one is not a complete file list. */
const TRUNCATED_COMMIT_COUNT = 15;

const commitFiles = z.object({
	added: z.array(z.unknown()).optional(),
	modified: z.array(z.unknown()).optional(),
	removed: z.array(z.unknown()).optional(),
});
type CommitFiles = z.infer<typeof commitFiles>;

/**
 * Union of the added, modified and removed paths. Null (unknown) when the list is over the cap or an
 * entry is unusably long: a partial list could produce a false "nothing relevant changed". Entries
 * that are not strings are ignored.
 */
function collectChangedFiles(commits: readonly CommitFiles[]): string[] | null {
	const files = new Set<string>();
	for (const commit of commits) {
		for (const list of [commit.added, commit.modified, commit.removed]) {
			for (const entry of list ?? []) {
				if (typeof entry !== "string") continue;
				if (entry.length > MAX_FILE_PATH_CHARS) return null;
				files.add(entry);
				if (files.size > MAX_CHANGED_FILES) return null;
			}
		}
	}
	return [...files];
}

/** Commits arrive as an array of objects; anything else (or an entry of the wrong shape) means unknown. */
function commitsOf(value: unknown): CommitFiles[] | null {
	if (value === undefined) return [];
	const parsed = z.array(commitFiles).safeParse(value);
	return parsed.success ? parsed.data : null;
}

const GithubPush = z.object({
	ref: z.string(),
	after: z.string().optional(),
	deleted: z.boolean().optional(),
	repository: githubRepository,
	commits: z.unknown().optional(),
	head_commit: z.unknown().optional(),
});

const prSide = z.object({
	ref: z.string(),
	sha: z.string().optional(),
	repo: z.object({ full_name: z.string() }).nullable().optional(),
});
const GithubPullRequest = z.object({
	action: z.string(),
	number: z.number().int().positive(),
	pull_request: z.object({ head: prSide, base: prSide }),
	repository: githubRepository,
});

const GitlabProject = z.object({
	git_http_url: z.string().optional(),
	web_url: z.string().optional(),
});
const GitlabPush = z.object({
	ref: z.string(),
	checkout_sha: z.string().nullable().optional(),
	after: z.string().optional(),
	total_commits_count: z.number().int().nonnegative().optional(),
	commits: z.unknown().optional(),
	project: GitlabProject,
});
const GitlabMergeRequest = z.object({
	project: GitlabProject,
	object_attributes: z.object({
		action: z.string().optional(),
		iid: z.number().int().positive(),
		source_branch: z.string(),
		target_branch: z.string(),
		source_project_id: z.number().int(),
		target_project_id: z.number().int(),
		oldrev: z.string().nullable().optional(),
		last_commit: z.object({ id: z.string() }).nullable().optional(),
	}),
});

const bitbucketRepository = z.object({
	full_name: z.string().optional(),
	links: z.object({ html: z.object({ href: z.string() }) }).optional(),
});
const BitbucketPush = z.object({
	push: z.object({
		changes: z
			.array(
				z.object({
					new: z
						.object({
							type: z.string(),
							name: z.string(),
							target: z.object({ hash: z.string() }).optional(),
						})
						.nullable(),
				}),
			)
			.max(100),
	}),
	repository: bitbucketRepository,
});
const bitbucketSide = z.object({
	branch: z.object({ name: z.string() }),
	commit: z.object({ hash: z.string() }).nullable().optional(),
	repository: z.object({ full_name: z.string() }).optional(),
});
const BitbucketPullRequest = z.object({
	pullrequest: z.object({
		id: z.number().int().positive(),
		source: bitbucketSide,
		destination: bitbucketSide,
	}),
	repository: bitbucketRepository,
});

const BRANCH_PREFIX = "refs/heads/";
const branchOf = (ref: string): string | null =>
	ref.startsWith(BRANCH_PREFIX) ? ref.slice(BRANCH_PREFIX.length) : null;

const same = (a: string | undefined, b: string | undefined): boolean =>
	a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

function githubChangedFiles(commits: unknown, headCommit: unknown): string[] | null {
	const list = commitsOf(commits);
	if (list === null || list.length >= TRUNCATED_COMMIT_COUNT) return null;
	if (list.length > 0) return collectChangedFiles(list);
	const head = commitFiles.safeParse(headCommit);
	return head.success ? collectChangedFiles([head.data]) : null;
}

function gitlabChangedFiles(commits: unknown, total: number | undefined): string[] | null {
	const list = commitsOf(commits);
	if (list === null || list.length === 0) return null;
	if (total !== undefined && total > list.length) return null;
	return collectChangedFiles(list);
}

/** GitHub, Gitea, Gogs/Forgejo and "generic" share one payload family. */
function githubFamily(event: string, body: unknown): NormalizedEvent | null {
	if (event === "push") {
		const p = GithubPush.safeParse(body);
		if (!p.success) return null;
		const branch = branchOf(p.data.ref);
		if (!branch) return { kind: "ignored", reason: "not a branch" };
		if (p.data.deleted || (p.data.after && ZERO_SHA.test(p.data.after))) {
			return { kind: "ignored", reason: "branch deleted" };
		}
		return {
			kind: "push",
			repoUrls: urlList(p.data.repository.clone_url, p.data.repository.html_url),
			refs: [{ branch, commit: p.data.after ?? null }],
			changedFiles: githubChangedFiles(p.data.commits, p.data.head_commit),
		};
	}
	if (event === "pull_request") {
		const p = GithubPullRequest.safeParse(body);
		if (!p.success) return null;
		const { action, pull_request: pr } = p.data;
		const deploy = ["opened", "reopened", "synchronize", "synchronized"].includes(action);
		if (!deploy && action !== "closed") return { kind: "ignored", reason: "pull request action" };
		return {
			kind: "pullRequest",
			action: deploy ? "deploy" : "remove",
			number: p.data.number,
			repoUrls: urlList(p.data.repository.clone_url, p.data.repository.html_url),
			baseBranch: pr.base.ref,
			headBranch: pr.head.ref,
			commit: pr.head.sha ?? null,
			sameRepo: same(pr.head.repo?.full_name, pr.base.repo?.full_name),
		};
	}
	return { kind: "ignored", reason: "event type" };
}

function gitlab(event: string, body: unknown): NormalizedEvent | null {
	if (event === "Push Hook") {
		const p = GitlabPush.safeParse(body);
		if (!p.success) return null;
		const branch = branchOf(p.data.ref);
		if (!branch) return { kind: "ignored", reason: "not a branch" };
		const commit = p.data.checkout_sha ?? p.data.after ?? null;
		if (!commit || ZERO_SHA.test(commit)) return { kind: "ignored", reason: "branch deleted" };
		return {
			kind: "push",
			repoUrls: urlList(p.data.project.git_http_url, p.data.project.web_url),
			refs: [{ branch, commit }],
			changedFiles: gitlabChangedFiles(p.data.commits, p.data.total_commits_count),
		};
	}
	if (event === "Merge Request Hook") {
		const p = GitlabMergeRequest.safeParse(body);
		if (!p.success) return null;
		const a = p.data.object_attributes;
		// "update" also fires for title and label edits; only a new commit (oldrev) is a code change.
		const deploy =
			a.action === "open" || a.action === "reopen" || (a.action === "update" && Boolean(a.oldrev));
		const remove = a.action === "close" || a.action === "merge";
		if (!deploy && !remove) return { kind: "ignored", reason: "merge request action" };
		return {
			kind: "pullRequest",
			action: deploy ? "deploy" : "remove",
			number: a.iid,
			repoUrls: urlList(p.data.project.git_http_url, p.data.project.web_url),
			baseBranch: a.target_branch,
			headBranch: a.source_branch,
			commit: a.last_commit?.id ?? null,
			sameRepo: a.source_project_id === a.target_project_id,
		};
	}
	return { kind: "ignored", reason: "event type" };
}

function bitbucket(event: string, body: unknown): NormalizedEvent | null {
	if (event === "repo:push") {
		const p = BitbucketPush.safeParse(body);
		if (!p.success) return null;
		const refs = p.data.push.changes.flatMap((c) =>
			c.new?.type === "branch" ? [{ branch: c.new.name, commit: c.new.target?.hash ?? null }] : [],
		);
		if (refs.length === 0) return { kind: "ignored", reason: "no branch updated" };
		return {
			kind: "push",
			repoUrls: urlList(p.data.repository.links?.html.href),
			refs,
			// Bitbucket push payloads carry no file lists.
			changedFiles: null,
		};
	}
	const deploy = event === "pullrequest:created" || event === "pullrequest:updated";
	const remove = event === "pullrequest:fulfilled" || event === "pullrequest:rejected";
	if (deploy || remove) {
		const p = BitbucketPullRequest.safeParse(body);
		if (!p.success) return null;
		const { pullrequest: pr } = p.data;
		return {
			kind: "pullRequest",
			action: deploy ? "deploy" : "remove",
			number: pr.id,
			repoUrls: urlList(p.data.repository.links?.html.href),
			baseBranch: pr.destination.branch.name,
			headBranch: pr.source.branch.name,
			commit: pr.source.commit?.hash ?? null,
			sameRepo: same(pr.source.repository?.full_name, pr.destination.repository?.full_name),
		};
	}
	return { kind: "ignored", reason: "event type" };
}

function deliveryIdOf(kind: string, headers: Headers, bodyHash: string): string {
	const candidates =
		kind === "gitlab"
			? [headers.get("x-gitlab-event-uuid"), headers.get("idempotency-key")]
			: kind === "bitbucket"
				? [headers.get("x-request-uuid")]
				: [headers.get("x-github-delivery"), headers.get("x-gitea-delivery")];
	const found = candidates.find(
		(c): c is string => typeof c === "string" && DELIVERY_ID_RE.test(c),
	);
	// Without a provider id the body hash still makes a byte-identical replay a no-op.
	return found ?? `sha256:${bodyHash}`;
}

/** Decode an authenticated delivery. `ok: false` means the payload was not what this provider sends. */
export function parseDelivery(kind: string, headers: Headers, rawBody: string): ParsedDelivery {
	let body: unknown;
	try {
		body = JSON.parse(rawBody);
	} catch {
		return { ok: false };
	}
	const deliveryId = deliveryIdOf(kind, headers, sha256Hex(rawBody));
	let event: NormalizedEvent | null;
	if (kind === "gitlab") event = gitlab(headers.get("x-gitlab-event") ?? "", body);
	else if (kind === "bitbucket") event = bitbucket(headers.get("x-event-key") ?? "", body);
	else {
		const name =
			headers.get("x-github-event") ?? headers.get("x-gitea-event") ?? headers.get("x-gogs-event");
		event = githubFamily(name ?? "", body);
	}
	return event ? { ok: true, event, deliveryId } : { ok: false };
}

/** `host/path` in lower case without scheme, credentials, `.git` or trailing slash; null for anything unparsable. */
export function normalizeRepoUrl(value: string): string | null {
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
		return `${url.host}${path}`.toLowerCase();
	} catch {
		return null;
	}
}

/** Service refs may be written `main` or `refs/heads/main`. */
export const normalizeBranch = (ref: string): string =>
	ref.startsWith(BRANCH_PREFIX) ? ref.slice(BRANCH_PREFIX.length) : ref;
