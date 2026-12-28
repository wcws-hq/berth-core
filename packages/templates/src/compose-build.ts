import path from "node:path";
import { ENV_KEY_RE, type GitSource } from "@wcws/shared";
import { type Context, type Dict, interpolateOrThrow, isDict, unsupported } from "./context";
import { isSecretEntry } from "./secret-entry";

/** Build keys that change nothing about what is built from the repository. They are dropped with a note. */
const COSMETIC_BUILD_KEYS = new Set([
	"cache_from",
	"cache_to",
	"labels",
	"platforms",
	"pull",
	"no_cache",
	"tags",
]);
const BUILD_KEYS = new Set(["context", "dockerfile", "target", "args"]);
const BLOCKED_BUILD_REASONS: Record<string, string> = {
	dockerfile_inline:
		"inline Dockerfiles are not supported, commit the Dockerfile to the repository",
	additional_contexts: "additional build contexts can reach outside the repository",
	ssh: "SSH agent forwarding into a build is not supported",
	secrets: "build secrets are not supported",
	network: "custom build networks are not supported",
	extra_hosts: "extra_hosts entries cannot be applied to a build",
	privileged: "privileged builds are forbidden by platform policy",
	entitlements: "build entitlements (host network, security.insecure) are forbidden",
	isolation: "build isolation modes cannot be applied",
	ulimits: "ulimits cannot be applied to a build",
	shm_size: "shared memory sizing cannot be applied to a build",
};

const REMOTE_CONTEXT = /^([a-z][a-z0-9+.-]*:\/\/|git@|github\.com[/:]|gitlab\.com[/:])/i;

/** A repository-relative path: posix, normalized, never absolute and never leaving the repository. */
function insideRepository(candidate: string): string | null {
	if (candidate.includes("\0") || candidate.includes("\\") || candidate.startsWith("~"))
		return null;
	if (path.posix.isAbsolute(candidate)) return null;
	const normalized = path.posix.normalize(candidate);
	if (normalized === ".." || normalized.startsWith("../")) return null;
	return normalized === "" ? "." : normalized.replace(/\/$/, "") || ".";
}

function buildArgs(ctx: Context, service: string, raw: unknown): Record<string, string> {
	const where = `${service}.build.args`;
	const out: Record<string, string> = {};
	const pairs: Array<[string, unknown]> = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			const line = String(item);
			const eq = line.indexOf("=");
			pairs.push(eq === -1 ? [line, null] : [line.slice(0, eq), line.slice(eq + 1)]);
		}
	} else if (isDict(raw)) pairs.push(...Object.entries(raw));
	else if (raw !== undefined) unsupported(ctx, where, "must be a list or a map");
	for (const [key, value] of pairs) {
		if (!ENV_KEY_RE.test(key)) unsupported(ctx, where, `invalid build argument name "${key}"`);
		const resolved =
			value === null || value === undefined
				? ctx.envLookup(key)
				: interpolateOrThrow(ctx, String(value), `${where}.${key}`);
		if (!resolved) {
			ctx.notes.push(`${service}: build argument ${key} has no value and was omitted`);
			continue;
		}
		if (isSecretEntry(key, resolved)) {
			unsupported(
				ctx,
				`${where}.${key}`,
				"looks like a credential; build arguments are stored in the service spec and in the image history, pass it as a runtime secret instead",
			);
		}
		out[key] = resolved.text;
	}
	return out;
}

/**
 * Maps a compose `build:` onto the stack's own repository. The context becomes `rootDir` and the
 * Dockerfile path stays relative to it, exactly as the builder resolves them. Everything that could
 * read outside the repository (absolute or `..` contexts, remote contexts, extra contexts) is refused.
 */
export function composeBuildSource(ctx: Context, service: string, def: Dict): GitSource {
	const where = `${service}.build`;
	const git = ctx.compose?.git;
	if (!git) {
		return unsupported(
			ctx,
			where,
			"building needs a git repository source; a pasted file can only run published images",
		);
	}
	const raw = def.build;
	const build: Dict = typeof raw === "string" ? { context: raw } : isDict(raw) ? raw : {};
	if (typeof raw !== "string" && !isDict(raw)) {
		unsupported(ctx, where, "must be a path or a map");
	}
	for (const key of Object.keys(build)) {
		if (BUILD_KEYS.has(key)) continue;
		if (COSMETIC_BUILD_KEYS.has(key)) {
			ctx.notes.push(`${service}: build.${key} is ignored`);
			continue;
		}
		unsupported(
			ctx,
			`${where}.${key}`,
			BLOCKED_BUILD_REASONS[key] ?? "this build option is not supported",
		);
	}

	const text = (field: string, fallback: string): string =>
		build[field] === undefined
			? fallback
			: interpolateOrThrow(ctx, String(build[field]), `${where}.${field}`).text;
	const context = text("context", ".");
	if (REMOTE_CONTEXT.test(context)) {
		unsupported(
			ctx,
			`${where}.context`,
			"remote build contexts are not supported, build from the repository of the stack",
		);
	}
	const rootDir = insideRepository(path.posix.join(git.composeDir, context));
	if (rootDir === null || path.posix.isAbsolute(context) || context.startsWith("~")) {
		unsupported(ctx, `${where}.context`, `"${context}" is outside the repository`);
	}
	const dockerfile = insideRepository(text("dockerfile", "Dockerfile"));
	if (dockerfile === null) {
		unsupported(
			ctx,
			`${where}.dockerfile`,
			"the Dockerfile path must stay inside the build context",
		);
	}
	const target = build.target === undefined ? undefined : text("target", "");
	return {
		type: "git",
		repoUrl: git.repoUrl,
		ref: git.ref,
		...(git.gitProviderId ? { gitProviderId: git.gitProviderId } : {}),
		rootDir,
		build: {
			type: "dockerfile",
			dockerfilePath: dockerfile,
			...(target ? { target } : {}),
			args: buildArgs(ctx, service, build.args),
		},
	};
}
