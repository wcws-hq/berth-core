#!/usr/bin/env node
// Checks that every bare import of a bundle resolves and loads from a production node_modules tree,
// and that the tree holds no native addon. Usage: node scripts/verify-externals.mjs <bundle.mjs> <node_modules>
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";

const [bundle, modulesDir] = process.argv.slice(2);
if (!bundle || !modulesDir) {
	console.error("usage: verify-externals.mjs <bundle.mjs> <node_modules>");
	process.exit(2);
}
// Optional packages the bundles guard with try/catch or load only in development.
const OPTIONAL = new Set([
	"pino-pretty",
	"cpu-features",
	"supports-color",
	"bufferutil",
	"utf-8-validate",
]);
// Static imports start a line; dynamic imports and requires are calls.
const IMPORT_RE =
	/^import\s[^;\n]*?["']([^"'./][^"']*)["'];?$|(?:\bimport|\brequire)\s*\(\s*["']([^"'./][^"']*)["']\s*\)/gm;
const SPECIFIER_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(\/[\w./-]+)?$/i;

const specifiers = new Set();
for (const m of readFileSync(bundle, "utf8").matchAll(IMPORT_RE)) {
	const spec = m[1] ?? m[2];
	if (spec.startsWith("node:") || builtinModules.includes(spec.split("/")[0])) continue;
	if (!SPECIFIER_RE.test(spec)) continue;
	const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
	if (!OPTIONAL.has(pkg)) specifiers.add(spec);
}

// Load each specifier the way the bundle will: from a process whose cwd sits next to node_modules.
const cwd = resolve(dirname(modulesDir));
const failed = [];
for (const spec of [...specifiers].sort()) {
	try {
		execFileSync(
			process.execPath,
			["--input-type=module", "-e", `await import(${JSON.stringify(spec)})`],
			{
				cwd,
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
	} catch (e) {
		const detail =
			String(e.stderr ?? e.message)
				.split("\n")
				.find((l) => /Error/.test(l)) ?? "failed";
		failed.push(`${spec}: ${detail}`);
	}
}

function findNative(dir, found = []) {
	// Symlinks inside .pnpm point at real directories walked elsewhere (some dangle), so skip them.
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) findNative(path, found);
		else if (entry.isFile() && (entry.name.endsWith(".node") || entry.name === "binding.gyp"))
			found.push(path);
	}
	return found;
}
const native = findNative(modulesDir);
if (failed.length > 0 || native.length > 0) {
	if (failed.length > 0) console.error(`imports that do not load:\n${failed.join("\n")}`);
	if (native.length > 0) console.error(`native addons present:\n${native.join("\n")}`);
	process.exit(1);
}
console.log(`${bundle}: ${specifiers.size} external imports load, no native addons`);
