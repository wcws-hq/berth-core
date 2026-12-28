#!/usr/bin/env node
// Enforces the source-level hard rules from docs/ARCHITECTURE.md section 2:
//   1. no shell-string execution (exec/execSync from child_process, `shell: true`, `sh -c`)
//   2. no docker socket references outside the policy/guard files and the engine connector
//   7. no console.* outside CLI entry files
// Rule 4 (every tRPC procedure declares meta) is enforced by apps/api/src/router.test.ts instead.
// Usage: node scripts/check-invariants.mjs [--root <repo root>]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	".git",
	".tools",
	"vendor",
	"data",
	".vite",
]);

/** Files that may mention docker.sock, each for a reason that is not "mounting it into a workload". */
const DOCKER_SOCK_ALLOWED = new Map([
	["packages/shared/src/policy.ts", "policy: lists forbidden mount paths"],
	["packages/templates/src/compose.ts", "guard: rejects compose files that mount the socket"],
	[
		"packages/runtime-docker/src/runtime.ts",
		"engine connector: how the agent itself reaches the Docker Engine",
	],
]);

/**
 * Files that build `["sh", "-c", script]` as the command of a *workload container* (healthchecks and
 * database init). That argv runs inside the user's container, never on the control plane or a node.
 */
const SH_C_ALLOWED = new Map([
	["packages/templates/src/compose.ts", "converts compose healthchecks into container commands"],
	["packages/templates/src/databases.ts", "database container healthcheck and init commands"],
	[
		"apps/api/src/modules/schedule/command.ts",
		"wraps a schedule's command line as the argv of workload.exec, run inside the workload container only",
	],
	[
		"apps/api/src/modules/database/engine-commands.ts",
		"argv of the database engine terminal and the in-database password change, run inside the database container only; credentials stay in environment variables",
	],
	[
		"apps/api/src/modules/database/import-scripts.ts",
		"argv of the database import job containers (client tools piping the source into the target), run in short-lived containers only; credentials stay in environment variables",
	],
]);

/** CLI entry points whose job is to print to the terminal. */
const CONSOLE_ALLOWED = new Set([
	"apps/cli/src/main.ts",
	"apps/agent/src/main.ts",
	"apps/agent/src/cli.ts",
]);

const isTestFile = (rel) =>
	/(^|\/)(test|tests|__tests__)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);

/** Blank out comments (keeping newlines) so rules do not fire on prose. Strings are left intact. */
export function stripComments(src) {
	let out = "";
	let i = 0;
	const n = src.length;
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (c === "/" && d === "/") {
			while (i < n && src[i] !== "\n") {
				out += " ";
				i++;
			}
		} else if (c === "/" && d === "*") {
			out += "  ";
			i += 2;
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
				out += src[i] === "\n" ? "\n" : " ";
				i++;
			}
			out += "  ";
			i += 2;
		} else if (c === '"' || c === "'" || c === "`") {
			out += c;
			i++;
			while (i < n && src[i] !== c) {
				if (src[i] === "\\") {
					out += src[i] + (src[i + 1] ?? "");
					i += 2;
					continue;
				}
				if (src[i] === "\n" && c !== "`") break;
				out += src[i++];
			}
			out += src[i] ?? "";
			i++;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

function* matches(text, re) {
	const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
	for (let m = g.exec(text); m; m = g.exec(text)) yield m;
}

function childProcessBindings(text) {
	const named = new Set();
	const namespaces = new Set();
	const importRe = /import\s+([^;]*?)\s+from\s+["'](?:node:)?child_process["']/g;
	for (const m of matches(text, importRe)) {
		const clause = m[1];
		for (const ns of clause.matchAll(/\*\s+as\s+(\w+)/g)) namespaces.add(ns[1]);
		const braces = clause.match(/\{([^}]*)\}/);
		if (braces) {
			for (const part of braces[1].split(",")) {
				const [orig, alias] = part.trim().split(/\s+as\s+/);
				if (orig === "exec" || orig === "execSync") named.add(alias ?? orig);
			}
		}
		const def = clause.match(/^(\w+)\s*(?:,|$)/);
		if (def) namespaces.add(def[1]);
	}
	for (const m of matches(text, /(\w+)\s*=\s*require\(\s*["'](?:node:)?child_process["']\s*\)/))
		namespaces.add(m[1]);
	for (const m of matches(
		text,
		/\{([^}]*)\}\s*=\s*require\(\s*["'](?:node:)?child_process["']\s*\)/,
	)) {
		for (const part of m[1].split(",")) {
			const [orig, alias] = part.trim().split(/\s*:\s*/);
			if (orig === "exec" || orig === "execSync") named.add(alias ?? orig);
		}
	}
	return { named, namespaces };
}

/** Violations for one file's (comment-stripped) text. */
export function scanText(rel, raw) {
	const text = stripComments(raw);
	const found = [];
	const add = (index, rule, message) =>
		found.push({ file: rel, line: lineOf(text, index), rule, message });

	const { named, namespaces } = childProcessBindings(text);
	for (const name of named) {
		for (const m of matches(text, new RegExp(`(?<![\\w.$])${name}\\s*\\(`))) {
			add(m.index, "shell", `${name}() runs a shell string; use execFile/spawn with an argv array`);
		}
	}
	for (const ns of namespaces) {
		for (const m of matches(text, new RegExp(`(?<![\\w$])${ns}\\.(?:exec|execSync)\\s*\\(`))) {
			add(
				m.index,
				"shell",
				"child_process exec/execSync runs a shell string; use execFile/spawn with an argv array",
			);
		}
	}
	for (const m of matches(text, /\bshell\s*:\s*true\b/))
		add(m.index, "shell", "`shell: true` is forbidden");
	if (!SH_C_ALLOWED.has(rel)) {
		for (const m of matches(
			text,
			/["'`](?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)["'`]\s*,\s*["'`]-c["'`]/,
		)) {
			add(m.index, "shell", "`sh -c` shell invocation is forbidden");
		}
		for (const m of matches(text, /["'`](?:\/bin\/)?(?:sh|bash|zsh) -c\b/)) {
			add(m.index, "shell", "`sh -c` shell invocation is forbidden");
		}
	}

	if (!DOCKER_SOCK_ALLOWED.has(rel)) {
		for (const m of matches(text, /docker\.sock/)) {
			add(
				m.index,
				"docker-sock",
				"docker.sock must not be referenced here (only policy/guard files and the engine connector may)",
			);
		}
	}
	if (!CONSOLE_ALLOWED.has(rel)) {
		for (const m of matches(text, /(?<![\w$.])console\.\w+/)) {
			add(
				m.index,
				"console",
				"use getLogger() from @wcws/logger; console.* is only for CLI entry files",
			);
		}
	}
	return found;
}

function* walk(dir) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		if (e.isDirectory()) {
			if (!SKIP_DIRS.has(e.name)) yield* walk(join(dir, e.name));
		} else if (e.isFile() && SOURCE_EXT.test(e.name) && !e.name.endsWith(".d.ts")) {
			yield join(dir, e.name);
		}
	}
}

/**
 * Rule 8: one version. The root package.json is the source of truth (`VERSION` in @wcws/shared,
 * the image label and the release scripts read it); every workspace package must carry the same.
 * Skipped when the root has no package.json (unit-test fixtures).
 */
export function versionViolations(root) {
	let rootVersion;
	try {
		rootVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
	} catch {
		return [];
	}
	const out = [];
	for (const top of ["apps", "packages"]) {
		let names;
		try {
			names = readdirSync(join(root, top));
		} catch {
			continue;
		}
		for (const name of names) {
			const rel = `${top}/${name}/package.json`;
			let version;
			try {
				version = JSON.parse(readFileSync(join(root, rel), "utf8")).version;
			} catch {
				continue;
			}
			if (version !== rootVersion) {
				out.push({
					file: rel,
					line: 1,
					rule: "version",
					message: `version ${version} differs from the root package.json (${rootVersion}); bump them together`,
				});
			}
		}
	}
	return out;
}

export function scan(root) {
	const violations = [];
	let files = 0;
	for (const top of ["apps", "packages"]) {
		const dir = join(root, top);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		for (const file of walk(dir)) {
			const rel = relative(root, file).split(sep).join("/");
			if (isTestFile(rel)) continue;
			files++;
			violations.push(...scanText(rel, readFileSync(file, "utf8")));
		}
	}
	violations.push(...versionViolations(root));
	return { violations, files };
}

function main() {
	const args = process.argv.slice(2);
	const i = args.indexOf("--root");
	const root =
		i >= 0 && args[i + 1] ? args[i + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");
	const { violations, files } = scan(root);
	if (violations.length === 0) {
		process.stdout.write(`invariants: ok (${files} source files checked)\n`);
		return;
	}
	for (const v of violations)
		process.stderr.write(`${v.file}:${v.line}  [${v.rule}]  ${v.message}\n`);
	process.stderr.write(`invariants: ${violations.length} violation(s) in ${files} source files\n`);
	process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
