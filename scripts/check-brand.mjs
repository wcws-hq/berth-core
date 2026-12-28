// check-brand.mjs: keeps the old product name out of anything people read.
//
// The product is called Berth. The old name, "WCWS Control" (or the bare word WCWS), must not appear in the UI
// strings, docs, scripts or release package names. Technical identifiers that still say wcws (WCWS_* settings,
// wcws-* containers, the wcws CLI, the wcws.io/* labels and so on) are fine: they are lower case or carry a
// prefix and are listed in docs/INTERNAL-NAMES.md. This check flags:
//   - the words "WCWS Control" and "WCWS" typed in prose or UI text
//   - the old release package names (wcws-control-<version>..., wcws-agent-<version>-linux-...)
// A line is exempt only when it matches an entry of ALLOWED below, each with the reason it stays.
//
// Usage: node scripts/check-brand.mjs [root]   (exit 1 when something is found)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([
	"node_modules",
	"data",
	"dist",
	"dist-release",
	".git",
	".turbo",
	"coverage",
]);
const SKIP_FILES = new Set(["pnpm-lock.yaml", "docs/INTERNAL-NAMES.md", "scripts/check-brand.mjs"]);
const TEXT =
	/\.(ts|tsx|mjs|js|json|md|sh|yml|yaml|html|css|svg|pem|service|path|timer|txt)$|(^|\/)(Dockerfile[^/]*|LICENSE|NOTICE)$/;

const OLD_NAME = /\bWCWS Control\b/;
const BARE_NAME = /\bWCWS\b/;
const OLD_PACKAGE = /\bwcws-(?:control|agent)-[$<{0-9%]/;

/** file: exact relative path; line: regex the offending line must match. Keep this list short. */
const ALLOWED = [
	{
		file: "packages/crypto/src/pki.ts",
		line: /O=WCWS\b/,
		why: "certificate subjects of the existing PKI; agents and gateways already hold certificates with them",
	},
	{
		file: "apps/api/src/modules/gateway/pki.ts",
		line: /commonName: "WCWS Control CA"/,
		why: "common name of the certificate authority that running installs already hold",
	},
	{
		file: "CHANGELOG.md",
		line: /formerly WCWS Control/,
		why: "the changelog records the rename",
	},
	{
		file: "scripts/check-help.mjs",
		line: /\\bWCWS\\b/,
		why: "the help check still rejects the bare old name in guides",
	},
	{
		file: "apps/web/src/features/help/check-help.test.ts",
		line: /The WCWS tool/,
		why: "test input for the help check's old name rule",
	},
];

export function scanText(path, text) {
	const found = [];
	text.split("\n").forEach((line, i) => {
		const kind = OLD_NAME.test(line)
			? 'the old product name "WCWS Control"; write Berth'
			: BARE_NAME.test(line)
				? 'the bare old product name "WCWS"; write Berth'
				: OLD_PACKAGE.test(line)
					? "an old release package name; use berth-control-<version> or berth-agent-<version>"
					: null;
		if (!kind) return;
		if (ALLOWED.some((a) => a.file === path && a.line.test(line))) return;
		found.push({ path, line: i + 1, kind });
	});
	return found;
}

function* walk(dir) {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) yield* walk(full);
		else if (st.isFile()) yield full;
	}
}

function run(root) {
	const found = [];
	for (const file of walk(root)) {
		const path = relative(root, file).split(sep).join("/");
		if (SKIP_FILES.has(path) || !TEXT.test(path)) continue;
		found.push(...scanText(path, readFileSync(file, "utf8")));
	}
	return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "..", ".."));
	const found = run(root);
	for (const f of found) console.error(`${f.path}:${f.line}  ${f.kind}`);
	if (found.length > 0) {
		console.error(`\nbrand check failed: ${found.length} place(s) still use the old name.`);
		process.exit(1);
	}
	console.log("brand check ok: no old product name in user facing text");
}
