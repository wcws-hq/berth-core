import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	basicAuthHeader,
	cloneRepo,
	dirSize,
	displayRepoUrl,
	type GitRunner,
	gitEnv,
	resolveInside,
	tokenVariants,
	validateGitRef,
	validateRepoUrl,
} from "../src/git";
import { makeScrubber } from "../src/util";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const SHA = "0123456789abcdef0123456789abcdef01234567";

let tmp: string;
beforeEach(async () => {
	tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "wcws-git-test-")));
});
afterEach(async () => {
	await rm(tmp, { recursive: true, force: true });
});

function rejectsWith(fn: () => unknown, code: AppError["code"], message?: RegExp) {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(AppError);
		expect((e as AppError).code).toBe(code);
		if (message) expect((e as AppError).message).toMatch(message);
		return;
	}
	throw new Error("expected the call to throw");
}

describe("validateRepoUrl", () => {
	it("accepts plain https URLs", () => {
		const url = validateRepoUrl("https://github.com/acme/web.git", { allowFileUrls: false });
		expect(url.hostname).toBe("github.com");
	});

	it.each([
		["http://github.com/acme/web.git", /https/],
		["git://github.com/acme/web.git", /https/],
		["ssh://git@github.com/acme/web.git", /https/],
		["ext::sh -c touch /tmp/pwned", /malformed/],
		["--upload-pack=touch /tmp/x", /malformed/],
		["https://github.com/acme/web.git --upload-pack=x", /malformed/],
		["not a url", /malformed/],
		["", /malformed/],
	])("rejects %s", (raw, message) => {
		rejectsWith(() => validateRepoUrl(raw, { allowFileUrls: false }), "BAD_REQUEST", message);
	});

	it("rejects file URLs unless explicitly allowed", () => {
		rejectsWith(
			() => validateRepoUrl("file:///tmp/repo", { allowFileUrls: false }),
			"BAD_REQUEST",
			/https/,
		);
		expect(validateRepoUrl("file:///tmp/repo", { allowFileUrls: true }).protocol).toBe("file:");
	});

	it("rejects credentials embedded in the URL", () => {
		rejectsWith(
			() =>
				validateRepoUrl("https://user:secret@github.com/acme/web.git", { allowFileUrls: false }),
			"BAD_REQUEST",
			/credentials/,
		);
		rejectsWith(
			() => validateRepoUrl(`https://${TOKEN}@github.com/acme/web.git`, { allowFileUrls: false }),
			"BAD_REQUEST",
			/credentials/,
		);
	});

	it("rejects cloud metadata endpoints but allows self-hosted LAN servers", () => {
		rejectsWith(
			() => validateRepoUrl("https://169.254.169.254/latest", { allowFileUrls: false }),
			"BAD_REQUEST",
			/not allowed/,
		);
		rejectsWith(
			() => validateRepoUrl("https://metadata.google.internal/x", { allowFileUrls: false }),
			"BAD_REQUEST",
		);
		expect(
			validateRepoUrl("https://192.168.1.20:3000/acme/web.git", { allowFileUrls: false }).port,
		).toBe("3000");
	});

	it("never exposes credentials or local paths in the display URL", () => {
		const url = validateRepoUrl("https://git.example.com/acme/web.git?x=1#frag", {
			allowFileUrls: false,
		});
		expect(displayRepoUrl(url)).toBe("https://git.example.com/acme/web.git");
		expect(displayRepoUrl(new URL("file:///Users/me/secret-project"))).toBe(
			"file:///local-repository",
		);
	});
});

describe("validateGitRef", () => {
	it.each([
		"main",
		"feature/new-ui",
		"v1.2.3",
		"release_2024",
		"refs/heads/main",
		SHA,
		"user@host",
		"a+b",
	])("accepts %s", (ref) => {
		expect(validateGitRef(ref)).toBe(ref);
	});

	it.each([
		"",
		"-x",
		"--upload-pack=touch x",
		"+refs/heads/*:refs/heads/*",
		"a..b",
		"a//b",
		"a b",
		"a:b",
		"a\nb",
		"branch@{1}",
		"trailing/",
		"name.lock",
		"a".repeat(256),
		"$(id)",
		"a;b",
		"a`b`",
	])("rejects %j", (ref) => {
		rejectsWith(() => validateGitRef(ref), "BAD_REQUEST", /git ref/);
	});
});

describe("git credentials", () => {
	const url = new URL("https://github.com/acme/web.git");

	it("scopes the Authorization header to the repository origin through GIT_CONFIG_* only", () => {
		const env = gitEnv({ url, token: TOKEN, home: tmp, allowFileUrls: false });
		const count = Number(env.GIT_CONFIG_COUNT);
		const entries = Array.from({ length: count }, (_, i) => [
			env[`GIT_CONFIG_KEY_${i}`],
			env[`GIT_CONFIG_VALUE_${i}`],
		]);
		const header = entries.find(([k]) => k === "http.https://github.com/.extraHeader");
		expect(header?.[1]).toBe(basicAuthHeader(url, TOKEN));
		// the token itself appears only inside that one config value
		const holders = Object.entries(env).filter(([, v]) =>
			v.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")),
		);
		expect(holders.map(([k]) => k)).toHaveLength(1);
		expect(Object.values(env).filter((v) => v === TOKEN)).toHaveLength(0);
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
		expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(entries).toContainEqual(["credential.helper", ""]);
	});

	it("sends no Authorization header without a token and allows file only when enabled", () => {
		const env = gitEnv({ url, home: tmp, allowFileUrls: true });
		expect(JSON.stringify(env)).not.toContain("extraHeader");
		expect(env.GIT_ALLOW_PROTOCOL).toBe("https:file");
	});

	it("uses provider specific usernames and honours user:secret tokens", () => {
		const decode = (h: string) => Buffer.from(h.split(" ").pop() ?? "", "base64").toString();
		expect(decode(basicAuthHeader(url, "tok"))).toBe("x-access-token:tok");
		expect(decode(basicAuthHeader(new URL("https://bitbucket.org/a/b.git"), "tok"))).toBe(
			"x-token-auth:tok",
		);
		expect(decode(basicAuthHeader(url, "deploy:pw"))).toBe("deploy:pw");
	});

	it("lists every token-derived string for the scrubber", () => {
		const variants = tokenVariants(url, TOKEN);
		const scrub = makeScrubber(variants);
		const header = basicAuthHeader(url, TOKEN);
		expect(scrub(`fatal: ${header}`)).not.toContain(TOKEN);
		expect(scrub(`fatal: ${header}`)).not.toContain(header.split(" ").pop() ?? "");
		expect(tokenVariants(url, undefined)).toEqual([]);
	});
});

describe("cloneRepo with a recording runner", () => {
	const url = new URL("https://github.com/acme/web.git");

	function recorder(onRun?: (argv: string[]) => { stdout?: string; stderr?: string } | Error): {
		run: GitRunner;
		calls: { argv: string[]; env: Record<string, string>; cwd: string }[];
	} {
		const calls: { argv: string[]; env: Record<string, string>; cwd: string }[] = [];
		const run: GitRunner = async (argv, opts) => {
			calls.push({ argv, env: opts.env, cwd: opts.cwd });
			const custom = onRun?.(argv);
			if (custom instanceof Error) throw custom;
			if (argv[0] === "rev-parse") return { stdout: `${SHA}\n`, stderr: "" };
			return { stdout: custom?.stdout ?? "", stderr: custom?.stderr ?? "" };
		};
		return { run, calls };
	}

	function request(overrides: Partial<Parameters<typeof cloneRepo>[0]> = {}) {
		const lines: string[] = [];
		const scrub = makeScrubber(tokenVariants(url, TOKEN));
		return {
			lines,
			req: {
				url,
				ref: "main",
				token: TOKEN,
				workDir: tmp,
				signal: new AbortController().signal,
				allowFileUrls: false,
				onLine: (l: string) => lines.push(l),
				scrub,
				...overrides,
			},
		};
	}

	it("keeps the token out of argv, URL and emitted lines while still authenticating through env", async () => {
		const { run, calls } = recorder(() => ({
			stderr: `remote: sent ${basicAuthHeader(url, TOKEN)}\n`,
		}));
		const { req, lines } = request();
		const checkout = await cloneRepo(req, run);

		expect(checkout.commit).toBe(SHA);
		expect(calls.map((c) => c.argv[0])).toEqual(["init", "fetch", "checkout", "rev-parse"]);
		const fetch = calls[1];
		expect(fetch?.argv).toEqual([
			"fetch",
			"--quiet",
			"--depth",
			"1",
			"--no-tags",
			"--no-recurse-submodules",
			"--",
			"https://github.com/acme/web.git",
			"main",
		]);
		for (const call of calls) {
			expect(call.argv.join(" ")).not.toContain(TOKEN);
			expect(call.argv.join(" ")).not.toContain(
				Buffer.from(`x-access-token:${TOKEN}`).toString("base64"),
			);
			expect(call.cwd).toBe(path.join(tmp, "src"));
			expect(call.env.GIT_CONFIG_COUNT).toBeDefined();
			expect(call.env.HOME).toBe(tmp);
		}
		const joined = lines.join("\n");
		expect(joined).not.toContain(TOKEN);
		expect(joined).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
		expect(joined).toContain("Fetching main from https://github.com/acme/web.git");
	});

	it("scrubs the token from failure messages", async () => {
		const failure = Object.assign(new Error("Command failed"), {
			stderr: `fatal: unable to access: Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")} ${TOKEN}\n`,
		});
		const { run } = recorder((argv) => (argv[0] === "fetch" ? failure : { stdout: "" }));
		const { req } = request();
		const error = await cloneRepo(req, run).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AppError);
		expect((error as AppError).code).toBe("RUNTIME_ERROR");
		expect((error as AppError).message).toContain("git fetch failed");
		expect((error as AppError).message).not.toContain(TOKEN);
		expect((error as AppError).message).not.toContain(
			Buffer.from(`x-access-token:${TOKEN}`).toString("base64"),
		);
	});

	it("removes .git from the working tree and returns the real path", async () => {
		const run: GitRunner = async (argv, opts) => {
			if (argv[0] === "init") await mkdir(path.join(opts.cwd, ".git"), { recursive: true });
			if (argv[0] === "init") await writeFile(path.join(opts.cwd, ".git", "config"), "[core]\n");
			if (argv[0] === "rev-parse") return { stdout: `${SHA}\n`, stderr: "" };
			return { stdout: "", stderr: "" };
		};
		const { req } = request({ token: undefined });
		const checkout = await cloneRepo(req, run);
		expect(checkout.dir).toBe(path.join(tmp, "src"));
		await expect(realpath(path.join(checkout.dir, ".git"))).rejects.toThrow();
	});

	it("rejects an unexpected commit id from git", async () => {
		const run: GitRunner = async () => ({ stdout: "not-a-sha\n", stderr: "" });
		const { req } = request();
		await expect(cloneRepo(req, run)).rejects.toThrow(/unexpected commit/);
	});

	it("propagates caller cancellation untouched", async () => {
		const ctl = new AbortController();
		const run: GitRunner = async () => {
			ctl.abort();
			throw new DOMException("aborted", "AbortError");
		};
		const { req } = request({ signal: ctl.signal });
		const error = await cloneRepo(req, run).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(DOMException);
	});
});

describe("resolveInside", () => {
	it("returns the real path of a directory inside the checkout", async () => {
		await mkdir(path.join(tmp, "apps", "web"), { recursive: true });
		expect(await resolveInside(tmp, "apps/web", "root directory")).toBe(
			path.join(tmp, "apps", "web"),
		);
		expect(await resolveInside(tmp, ".", "root directory")).toBe(tmp);
	});

	it.each(["..", "../x", "a/../../x", "/etc", "a\\..\\x", "a\0b"])("rejects %j", async (rel) => {
		await expect(resolveInside(tmp, rel, "root directory")).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	it("rejects a symlink that escapes the checkout", async () => {
		const outside = await mkdtemp(path.join(os.tmpdir(), "wcws-outside-"));
		try {
			const checkout = path.join(tmp, "checkout");
			await mkdir(checkout);
			await symlink(outside, path.join(checkout, "escape"));
			const error = await resolveInside(checkout, "escape", "root directory").catch(
				(e: unknown) => e,
			);
			expect(error).toMatchObject({ code: "BAD_REQUEST" });
			expect((error as AppError).message).toMatch(/outside the repository/);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("allows a symlink that stays inside", async () => {
		const checkout = path.join(tmp, "checkout");
		await mkdir(path.join(checkout, "real"), { recursive: true });
		await symlink("real", path.join(checkout, "alias"));
		expect(await resolveInside(checkout, "alias", "root directory")).toBe(
			path.join(checkout, "real"),
		);
	});

	it("reports a missing directory without leaking the host path", async () => {
		const error = await resolveInside(tmp, "nope", "root directory").catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "BAD_REQUEST" });
		expect((error as AppError).message).not.toContain(tmp);
	});
});

describe("dirSize", () => {
	it("sums files recursively and stops early past the limit", async () => {
		await mkdir(path.join(tmp, "a", "b"), { recursive: true });
		await writeFile(path.join(tmp, "one"), Buffer.alloc(100));
		await writeFile(path.join(tmp, "a", "two"), Buffer.alloc(200));
		await writeFile(path.join(tmp, "a", "b", "three"), Buffer.alloc(300));
		expect(await dirSize(tmp, 10_000)).toBe(600);
		expect(await dirSize(tmp, 150)).toBeGreaterThan(150);
	});
});
