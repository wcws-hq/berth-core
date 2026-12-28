#!/usr/bin/env node
// Sets the release version in the root package.json and in every workspace package.json, so
// `pnpm invariants` (which requires them all to match) cannot fail on a forgotten file.
//
//   node scripts/bump-version.mjs 0.2.3
//
// It rewrites only the top-level "version" line and leaves the rest of each file as it was.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
	console.error("usage: node scripts/bump-version.mjs <major.minor.patch>");
	process.exit(2);
}

const files = [join(root, "package.json")];
for (const group of ["apps", "packages"]) {
	for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
		if (entry.isDirectory()) files.push(join(root, group, entry.name, "package.json"));
	}
}

let changed = 0;
for (const file of files) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		continue;
	}
	const next = text.replace(/^(\t"version": ")[^"]*(",?)$/m, `$1${version}$2`);
	if (next === text) continue;
	writeFileSync(file, next);
	changed += 1;
}
console.log(`version ${version}: updated ${changed} of ${files.length} package.json files`);
