#!/usr/bin/env node
// Fails when a production node_modules tree (made by `pnpm deploy`) contains a package version that
// pnpm-lock.yaml does not pin. Usage: node scripts/verify-prod-deps.mjs <node_modules> [...]
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
const dirs = process.argv.slice(2);
if (dirs.length === 0) {
	console.error("usage: verify-prod-deps.mjs <node_modules> [...]");
	process.exit(2);
}

/** `@scope+name@1.2.3_peer@4` -> `@scope/name@1.2.3` */
function pinned(entry) {
	const at = entry.indexOf("@", 1);
	const name = entry.slice(0, at).replace("+", "/");
	const version = entry.slice(at + 1).split("_")[0];
	return `${name}@${version}`;
}

let checked = 0;
const unpinned = [];
for (const dir of dirs) {
	for (const entry of readdirSync(join(dir, ".pnpm"))) {
		if (entry === "node_modules" || entry === "lock.yaml") continue;
		const key = pinned(entry);
		checked++;
		if (!lock.includes(`\n  ${key}:`) && !lock.includes(`\n  '${key}':`))
			unpinned.push(`${dir}: ${key}`);
	}
}
if (unpinned.length > 0) {
	console.error(`not pinned by pnpm-lock.yaml:\n${unpinned.join("\n")}`);
	process.exit(1);
}
console.log(`verified ${checked} packages against pnpm-lock.yaml`);
