import { AppError } from "@wcws/shared";
import { z } from "zod";
import { type OutboundFetch, outboundFetch, type SafeResponse } from "../../safe-fetch";

export const GIT_KINDS = ["github", "gitlab", "gitea", "bitbucket", "generic"] as const;
export type GitKind = (typeof GIT_KINDS)[number];

export type ProviderCreds = {
	kind: GitKind;
	/** Self-hosted root, for example https://git.example.com. Null means the public cloud service. */
	baseUrl: string | null;
	username: string | null;
	token: string;
	/** `app`: `token` is a GitHub App installation token, which lists through `/installation/repositories`. */
	authMode?: "token" | "app";
};

export type RepoInfo = {
	fullName: string;
	cloneUrl: string;
	defaultBranch: string | null;
	private: boolean;
};
export type BranchInfo = { name: string; protected: boolean };
export type PageResult<T> = { items: T[]; hasMore: boolean };

const USER_AGENT = "wcws-control";
const REQUEST_TIMEOUT_MS = 10_000;

/** Kinds whose API root can be moved to a self-hosted server. */
export const SELF_HOSTABLE: readonly GitKind[] = ["github", "gitlab", "gitea", "generic"];
/** Kinds that cannot work without an explicit server address. */
export const NEEDS_BASE_URL: readonly GitKind[] = ["gitea", "generic"];

const trimRoot = (u: string): string => u.replace(/\/+$/, "");

/** The REST root of the provider, or null for kinds that have no API (generic). */
function apiRoot(c: Pick<ProviderCreds, "kind" | "baseUrl">): string | null {
	const base = c.baseUrl ? trimRoot(c.baseUrl) : null;
	switch (c.kind) {
		case "github":
			return base ? `${base}/api/v3` : "https://api.github.com";
		case "gitlab":
			return base ? `${base}/api/v4` : "https://gitlab.com/api/v4";
		case "gitea":
			return base ? `${base}/api/v1` : null;
		case "bitbucket":
			return "https://api.bitbucket.org/2.0";
		case "generic":
			return null;
	}
}

function authHeaders(c: ProviderCreds): Record<string, string> {
	switch (c.kind) {
		case "github":
			return {
				authorization: `Bearer ${c.token}`,
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
				"user-agent": USER_AGENT,
			};
		case "gitlab":
			return { "private-token": c.token, "user-agent": USER_AGENT };
		case "gitea":
			return { authorization: `token ${c.token}`, "user-agent": USER_AGENT };
		case "bitbucket":
			return {
				authorization: `Basic ${Buffer.from(`${c.username ?? ""}:${c.token}`).toString("base64")}`,
				"user-agent": USER_AGENT,
			};
		case "generic":
			return { "user-agent": USER_AGENT };
	}
}

async function api(
	c: ProviderCreds,
	path: string,
	query: Record<string, string | number>,
	fetcher: OutboundFetch,
	headers: Record<string, string> = {},
): Promise<SafeResponse> {
	const root = apiRoot(c);
	if (!root) throw new AppError("BAD_REQUEST", "This provider type has no API to query.");
	const url = new URL(`${root}${path}`);
	for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
	const res = await fetcher({
		url,
		headers: { ...authHeaders(c), ...headers },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	if (res.status === 401 || res.status === 403) {
		throw new AppError("BAD_REQUEST", "The provider rejected the token.");
	}
	if (res.status === 404) throw new AppError("NOT_FOUND", "The provider has no such resource.");
	if (res.status < 200 || res.status >= 300) {
		throw new AppError("BAD_REQUEST", `The provider answered HTTP ${res.status}.`);
	}
	return res;
}

function parseJson<T>(res: SafeResponse, schema: z.ZodType<T>): T {
	let raw: unknown;
	try {
		raw = JSON.parse(res.body);
	} catch {
		throw new AppError("BAD_REQUEST", "The provider sent an unreadable response.");
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		throw new AppError("BAD_REQUEST", "The provider sent an unexpected response.");
	}
	return parsed.data;
}

const hasNextLink = (res: SafeResponse): boolean => {
	const link = res.headers.link;
	return /rel="next"/.test(Array.isArray(link) ? link.join(",") : (link ?? ""));
};

/** Confirms the token works and returns the account it belongs to. */
export async function validateToken(
	c: ProviderCreds,
	fetcher: OutboundFetch = outboundFetch,
): Promise<{ account: string }> {
	if (c.kind === "generic") {
		await reachGeneric(c, fetcher);
		return { account: c.username ?? "token" };
	}
	const res = await api(c, "/user", {}, fetcher);
	switch (c.kind) {
		case "github":
		case "gitea":
			return { account: parseJson(res, z.object({ login: z.string() })).login };
		case "gitlab":
			return { account: parseJson(res, z.object({ username: z.string() })).username };
		case "bitbucket": {
			const u = parseJson(
				res,
				z.object({ username: z.string().optional(), nickname: z.string().optional() }),
			);
			return { account: u.username ?? u.nickname ?? c.username ?? "bitbucket" };
		}
	}
}

/** Generic git hosts expose no token introspection API, so only reachability is verified. */
async function reachGeneric(c: ProviderCreds, fetcher: OutboundFetch): Promise<void> {
	if (!c.baseUrl) throw new AppError("BAD_REQUEST", "A generic provider needs a server URL.");
	const basic = Buffer.from(`${c.username ?? "git"}:${c.token}`).toString("base64");
	const res = await fetcher({
		url: new URL(c.baseUrl),
		headers: { authorization: `Basic ${basic}`, "user-agent": USER_AGENT },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	if (res.status >= 500) {
		throw new AppError("BAD_REQUEST", `The server answered HTTP ${res.status}.`);
	}
}

const GithubRepo = z.object({
	full_name: z.string(),
	clone_url: z.string(),
	default_branch: z.string().nullable().optional(),
	private: z.boolean().default(false),
});
const GitlabRepo = z.object({
	path_with_namespace: z.string(),
	http_url_to_repo: z.string(),
	default_branch: z.string().nullable().optional(),
	visibility: z.string().optional(),
});
const BitbucketRepo = z.object({
	full_name: z.string(),
	is_private: z.boolean().default(false),
	mainbranch: z.object({ name: z.string() }).nullable().optional(),
	links: z.object({
		clone: z.array(z.object({ name: z.string(), href: z.string() })).default([]),
	}),
});

export async function listRepositories(
	c: ProviderCreds,
	page: number,
	perPage: number,
	fetcher: OutboundFetch = outboundFetch,
): Promise<PageResult<RepoInfo>> {
	switch (c.kind) {
		case "github": {
			if (c.authMode === "app") {
				const res = await api(
					c,
					"/installation/repositories",
					{ per_page: perPage, page },
					fetcher,
				);
				const body = parseJson(res, z.object({ repositories: z.array(GithubRepo) }));
				return {
					items: body.repositories.map((r) => ({
						fullName: r.full_name,
						cloneUrl: r.clone_url,
						defaultBranch: r.default_branch ?? null,
						private: r.private,
					})),
					hasMore: hasNextLink(res),
				};
			}
			const res = await api(c, "/user/repos", { per_page: perPage, page, sort: "pushed" }, fetcher);
			const rows = parseJson(res, z.array(GithubRepo));
			return {
				items: rows.map((r) => ({
					fullName: r.full_name,
					cloneUrl: r.clone_url,
					defaultBranch: r.default_branch ?? null,
					private: r.private,
				})),
				hasMore: hasNextLink(res),
			};
		}
		case "gitea": {
			const res = await api(c, "/user/repos", { limit: perPage, page }, fetcher);
			const rows = parseJson(res, z.array(GithubRepo));
			return {
				items: rows.map((r) => ({
					fullName: r.full_name,
					cloneUrl: r.clone_url,
					defaultBranch: r.default_branch ?? null,
					private: r.private,
				})),
				hasMore: hasNextLink(res) || rows.length === perPage,
			};
		}
		case "gitlab": {
			const res = await api(
				c,
				"/projects",
				{ membership: "true", per_page: perPage, page, order_by: "last_activity_at" },
				fetcher,
			);
			const rows = parseJson(res, z.array(GitlabRepo));
			return {
				items: rows.map((r) => ({
					fullName: r.path_with_namespace,
					cloneUrl: r.http_url_to_repo,
					defaultBranch: r.default_branch ?? null,
					private: r.visibility !== "public",
				})),
				hasMore: hasNextLink(res),
			};
		}
		case "bitbucket": {
			const res = await api(
				c,
				"/repositories",
				{ role: "member", pagelen: perPage, page, sort: "-updated_on" },
				fetcher,
			);
			const body = parseJson(
				res,
				z.object({ values: z.array(BitbucketRepo), next: z.string().optional() }),
			);
			return {
				items: body.values.map((r) => ({
					fullName: r.full_name,
					cloneUrl: r.links.clone.find((l) => l.name === "https")?.href ?? "",
					defaultBranch: r.mainbranch?.name ?? null,
					private: r.is_private,
				})),
				hasMore: body.next !== undefined,
			};
		}
		case "generic":
			throw new AppError("BAD_REQUEST", "Generic providers cannot list repositories.");
	}
}

const SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/** `owner/name` (GitLab allows nested groups). Rejects anything that could alter the API path. */
export function parseRepoPath(fullName: string): string[] {
	const parts = fullName.split("/");
	if (
		parts.length < 2 ||
		parts.length > 10 ||
		parts.some((p) => p === "." || p === ".." || !SEGMENT_RE.test(p))
	) {
		throw new AppError("BAD_REQUEST", "Repository must look like owner/name.");
	}
	return parts;
}

const BranchRow = z.object({ name: z.string(), protected: z.boolean().optional() });

export async function listBranches(
	c: ProviderCreds,
	repository: string,
	page: number,
	perPage: number,
	fetcher: OutboundFetch = outboundFetch,
): Promise<PageResult<BranchInfo>> {
	const parts = parseRepoPath(repository);
	const encoded = parts.map(encodeURIComponent);
	switch (c.kind) {
		case "github":
		case "gitea": {
			const res = await api(
				c,
				`/repos/${encoded.join("/")}/branches`,
				c.kind === "github" ? { per_page: perPage, page } : { limit: perPage, page },
				fetcher,
			);
			const rows = parseJson(res, z.array(BranchRow));
			return {
				items: rows.map((b) => ({ name: b.name, protected: b.protected ?? false })),
				hasMore: hasNextLink(res) || (c.kind === "gitea" && rows.length === perPage),
			};
		}
		case "gitlab": {
			const res = await api(
				c,
				`/projects/${encodeURIComponent(parts.join("/"))}/repository/branches`,
				{ per_page: perPage, page },
				fetcher,
			);
			const rows = parseJson(
				res,
				z.array(z.object({ name: z.string(), protected: z.boolean().optional() })),
			);
			return {
				items: rows.map((b) => ({ name: b.name, protected: b.protected ?? false })),
				hasMore: hasNextLink(res),
			};
		}
		case "bitbucket": {
			const res = await api(
				c,
				`/repositories/${encoded.join("/")}/refs/branches`,
				{ pagelen: perPage, page },
				fetcher,
			);
			const body = parseJson(
				res,
				z.object({ values: z.array(z.object({ name: z.string() })), next: z.string().optional() }),
			);
			return {
				items: body.values.map((b) => ({ name: b.name, protected: false })),
				hasMore: body.next !== undefined,
			};
		}
		case "generic":
			throw new AppError("BAD_REQUEST", "Generic providers cannot list branches.");
	}
}

const FILE_SEGMENT_RE = /^[A-Za-z0-9_.@+~ -]{1,255}$/;

/** A path inside a repository: no empty, `.` or `..` segments, no characters that could alter the API path. */
function parseFilePath(filePath: string): string[] {
	const parts = filePath.split("/");
	if (
		filePath.length > 512 ||
		parts.length > 20 ||
		parts.some((p) => p === "." || p === ".." || !FILE_SEGMENT_RE.test(p))
	) {
		throw new AppError(
			"BAD_REQUEST",
			"The file path must be a relative path inside the repository.",
		);
	}
	return parts;
}

/**
 * Reads one text file of a repository through the provider API with the provider's own token, so the
 * token only ever goes to the provider's host. Not available for generic git servers (no API).
 */
export async function fetchRepositoryFile(
	c: ProviderCreds,
	repository: string,
	ref: string,
	filePath: string,
	fetcher: OutboundFetch = outboundFetch,
): Promise<string> {
	const repoParts = parseRepoPath(repository).map(encodeURIComponent);
	const fileParts = parseFilePath(filePath).map(encodeURIComponent);
	const file = fileParts.join("/");
	switch (c.kind) {
		case "github":
			return (
				await api(c, `/repos/${repoParts.join("/")}/contents/${file}`, { ref }, fetcher, {
					accept: "application/vnd.github.raw+json",
				})
			).body;
		case "gitea":
			return (
				await api(c, `/repos/${repoParts.join("/")}/raw/${file}`, { ref }, fetcher, {
					accept: "text/plain",
				})
			).body;
		case "gitlab":
			return (
				await api(
					c,
					`/projects/${encodeURIComponent(parseRepoPath(repository).join("/"))}/repository/files/${encodeURIComponent(filePath)}/raw`,
					{ ref },
					fetcher,
					{ accept: "text/plain" },
				)
			).body;
		case "bitbucket":
			return (
				await api(
					c,
					`/repositories/${repoParts.join("/")}/src/${encodeURIComponent(ref)}/${file}`,
					{},
					fetcher,
					{ accept: "text/plain" },
				)
			).body;
		case "generic":
			throw new AppError(
				"BAD_REQUEST",
				"Generic git servers have no API to read files from; use GitHub, GitLab, Gitea or Bitbucket, or paste the compose file.",
			);
	}
}
