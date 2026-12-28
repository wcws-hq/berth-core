import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@wcws/shared";
import { getLimits } from "./limits";
import { sleepUnref } from "./util";

const REF_RE = /^[A-Za-z0-9_][A-Za-z0-9._/@+-]{0,254}$/;
const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SIZE_POLL_MS = 500;
const GIT_MAX_OUTPUT = 1024 * 1024;

/**
 * The only hosts we refuse outright are cloud metadata endpoints: self-hosted
 * Git servers on LAN addresses are a normal deployment for this product.
 */
const BLOCKED_HOSTS = ["169.254.169.254", "metadata.google.internal", "[fd00:ec2::254]"];

export function validateRepoUrl(raw: string, opts: { allowFileUrls: boolean }): URL {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (raw.length > 512 || /[\u0000-\u0020\u007f]/.test(raw)) {
		throw new AppError("BAD_REQUEST", "repository URL is malformed");
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new AppError("BAD_REQUEST", "repository URL is malformed");
	}
	if (url.protocol === "file:") {
		if (!opts.allowFileUrls) throw new AppError("BAD_REQUEST", "repository URL must use https");
		return url;
	}
	if (url.protocol !== "https:") throw new AppError("BAD_REQUEST", "repository URL must use https");
	if (url.username !== "" || url.password !== "") {
		throw new AppError(
			"BAD_REQUEST",
			"repository URL must not embed credentials; use a git provider token",
		);
	}
	if (url.hostname === "") throw new AppError("BAD_REQUEST", "repository URL has no host");
	const host = url.hostname.toLowerCase();
	if (BLOCKED_HOSTS.includes(host) || host.startsWith("169.254.") || host.startsWith("[fe80:")) {
		throw new AppError("BAD_REQUEST", "repository host is not allowed");
	}
	return url;
}

/** Branch, tag or full commit SHA. Anything that could be read as an option or refspec is rejected. */
export function validateGitRef(ref: string): string {
	if (
		!REF_RE.test(ref) ||
		ref.includes("..") ||
		ref.includes("//") ||
		ref.includes("@{") ||
		ref.endsWith("/") ||
		ref.endsWith(".lock")
	) {
		throw new AppError("BAD_REQUEST", "git ref must be a branch, tag or full commit SHA");
	}
	return ref;
}

/** Repository URL safe to put in image labels and logs. */
export function displayRepoUrl(url: URL): string {
	return url.protocol === "file:" ? "file:///local-repository" : `${url.origin}${url.pathname}`;
}

function bitbucketHost(host: string): boolean {
	return host === "bitbucket.org" || host.endsWith(".bitbucket.org");
}

/**
 * Authorization header value for the token. A `user:secret` token is used as is
 * (Gitea/GitLab deploy tokens); a bare token uses the conventional username.
 */
export function basicAuthHeader(url: URL, token: string): string {
	const credentials = token.includes(":")
		? token
		: `${bitbucketHost(url.hostname.toLowerCase()) ? "x-token-auth" : "x-access-token"}:${token}`;
	return `Authorization: Basic ${Buffer.from(credentials).toString("base64")}`;
}

/** Every string derived from the token that could show up in output, for scrubbing. */
export function tokenVariants(url: URL, token: string | undefined): string[] {
	if (!token) return [];
	const header = basicAuthHeader(url, token);
	return [token, header.slice(header.lastIndexOf(" ") + 1), header];
}

/**
 * Environment for git. Credentials travel only here (never argv, URL or the
 * working tree), scoped to the repository's own origin so a redirect cannot
 * forward them to another host.
 */
export function gitEnv(opts: {
	url: URL;
	token?: string;
	home: string;
	allowFileUrls: boolean;
}): Record<string, string> {
	const config: [string, string][] = [
		["credential.helper", ""],
		["transfer.fsckObjects", "true"],
		["core.protectNTFS", "true"],
		["core.protectHFS", "true"],
		["core.symlinks", "true"],
		["http.lowSpeedLimit", "1000"],
		["http.lowSpeedTime", "60"],
		["submodule.recurse", "false"],
		["advice.detachedHead", "false"],
		["init.defaultBranch", "main"],
	];
	if (opts.token && opts.url.protocol === "https:") {
		config.push([`http.${opts.url.origin}/.extraHeader`, basicAuthHeader(opts.url, opts.token)]);
	}
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: opts.home,
		LANG: "C",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ALLOW_PROTOCOL: opts.allowFileUrls ? "https:file" : "https",
		GIT_LFS_SKIP_SMUDGE: "1",
		GIT_CONFIG_COUNT: String(config.length),
	};
	config.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	return env;
}

type GitRunOptions = {
	cwd: string;
	env: Record<string, string>;
	signal: AbortSignal;
};
export type GitRunner = (
	argv: string[],
	opts: GitRunOptions,
) => Promise<{ stdout: string; stderr: string }>;

const runGit: GitRunner = (argv, opts) => {
	const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string }>();
	execFile(
		"git",
		argv,
		{
			cwd: opts.cwd,
			env: opts.env,
			signal: opts.signal,
			maxBuffer: GIT_MAX_OUTPUT,
			windowsHide: true,
		},
		(error, stdout, stderr) => {
			if (error) reject(Object.assign(error, { stdout, stderr }));
			else resolve({ stdout, stderr });
		},
	);
	return promise;
};

/** Sum of file sizes below `dir`, stopping early once `limit` is exceeded. Symlinks are not followed. */
export async function dirSize(dir: string, limit: number): Promise<number> {
	let total = 0;
	const stack = [dir];
	while (total <= limit) {
		const current = stack.pop();
		if (current === undefined) break;
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			continue; // removed while scanning
		}
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try {
					total += (await lstat(full)).size;
				} catch {
					// removed while scanning
				}
			}
		}
	}
	return total;
}

/** Calls `onExceed` if the directory grows past `maxBytes`. Returns a stop function. */
function watchSize(dir: string, maxBytes: number, onExceed: () => void): () => void {
	const stop = new AbortController();
	void (async () => {
		while (!stop.signal.aborted) {
			await sleepUnref(SIZE_POLL_MS, stop.signal);
			if (stop.signal.aborted) return;
			if ((await dirSize(dir, maxBytes)) > maxBytes) {
				onExceed();
				return;
			}
		}
	})();
	return () => stop.abort();
}

export type Checkout = {
	/** Working tree without `.git`. */
	dir: string;
	commit: string;
};

export type CloneRequest = {
	url: URL;
	ref: string;
	token?: string;
	/** Fresh, empty, private directory owned by the caller; the clone goes into `<workDir>/src`. */
	workDir: string;
	signal: AbortSignal;
	allowFileUrls: boolean;
	onLine(line: string): void;
	scrub(text: string): string;
};

function stderrOf(error: unknown): string {
	return error instanceof Error && "stderr" in error && typeof error.stderr === "string"
		? error.stderr
		: "";
}

/**
 * Shallow fetch of exactly one ref into `<workDir>/src`, then drops `.git`.
 * The caller owns `workDir` and must delete it.
 */
export async function cloneRepo(req: CloneRequest, run: GitRunner = runGit): Promise<Checkout> {
	const limits = getLimits();
	const dir = path.join(req.workDir, "src");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const env = gitEnv({
		url: req.url,
		token: req.token,
		home: req.workDir,
		allowFileUrls: req.allowFileUrls,
	});

	const sizeCtl = new AbortController();
	let exceeded = false;
	const signal = AbortSignal.any([
		req.signal,
		sizeCtl.signal,
		AbortSignal.timeout(limits.gitTimeoutMs),
	]);
	const stopWatch = watchSize(dir, limits.maxRepoBytes, () => {
		exceeded = true;
		sizeCtl.abort();
	});
	const git = async (argv: string[]): Promise<string> => {
		try {
			const { stdout, stderr } = await run(argv, { cwd: dir, env, signal });
			for (const line of stderr.split("\n")) if (line.trim() !== "") req.onLine(req.scrub(line));
			return stdout;
		} catch (error) {
			if (exceeded) {
				throw new AppError("POLICY_VIOLATION", "repository is larger than the build size limit");
			}
			if (req.signal.aborted) throw error;
			if (signal.aborted) throw new AppError("AGENT_TIMEOUT", "fetching the repository timed out");
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				throw new AppError("RUNTIME_ERROR", "git is not installed on this node");
			}
			const detail = req.scrub(stderrOf(error).trim().split("\n").slice(-3).join(" | "));
			throw new AppError("RUNTIME_ERROR", `git ${argv[0]} failed${detail ? `: ${detail}` : ""}`);
		}
	};

	try {
		req.onLine(`Fetching ${req.ref} from ${displayRepoUrl(req.url)}`);
		await git(["init", "--quiet"]);
		await git([
			"fetch",
			"--quiet",
			"--depth",
			"1",
			"--no-tags",
			"--no-recurse-submodules",
			"--",
			req.url.href,
			req.ref,
		]);
		await git(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"]);
		const commit = (await git(["rev-parse", "HEAD"])).trim();
		if (!COMMIT_RE.test(commit)) {
			throw new AppError("RUNTIME_ERROR", "git returned an unexpected commit id");
		}
		await rm(path.join(dir, ".git"), { recursive: true, force: true });
		req.onLine(`Checked out commit ${commit.slice(0, 12)}`);
		return { dir: await realpath(dir), commit };
	} finally {
		stopWatch();
	}
}

/**
 * Resolves `rel` below `root` (a realpath) and verifies the *real* location is
 * still inside it, so symlinks committed to the repository cannot escape.
 */
export async function resolveInside(root: string, rel: string, what: string): Promise<string> {
	if (rel.includes("\0") || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
		throw new AppError("BAD_REQUEST", `${what} must be a relative path inside the repository`);
	}
	let real: string;
	try {
		real = await realpath(path.resolve(root, rel));
	} catch {
		throw new AppError("BAD_REQUEST", `${what} was not found in the repository`);
	}
	if (real !== root && !real.startsWith(root + path.sep)) {
		throw new AppError("BAD_REQUEST", `${what} resolves outside the repository`);
	}
	return real;
}
