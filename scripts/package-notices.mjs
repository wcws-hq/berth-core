#!/usr/bin/env node
// Copyright Sohaib Khan | https://sohaib.com | sbwcws | 2026
// Licensed under the Apache License, Version 2.0 (see LICENSE).
// Run after the frozen install, before production pruning. No registry lookups.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (file) => readFileSync(file, "utf8").trimEnd();
const source = read(join(root, "THIRD_PARTY_NOTICES.md"));
const mit = read(join(root, "packages/templates/vendor/LICENSE"));
if (!source.includes(mit)) throw new Error("Refresh the Dokploy licence in THIRD_PARTY_NOTICES.md");
for (const font of ["geist", "geist-mono"]) {
	const text = read(join(root, "apps/web/node_modules/@fontsource-variable", font, "LICENSE"));
	const split = text.indexOf("\n");
	if (!source.includes(text.slice(0, split)) || !source.includes(text.slice(split))) {
		throw new Error(`Refresh the ${font} licence in THIRD_PARTY_NOTICES.md`);
	}
}

// These distributions declare MIT but omit the file. Use their own copyright
// statements with the MIT terms, not the template author's attribution.
const mitHolders = new Map([
	["@hono/trpc-server", "2022 - present, Yusuke Wada and Hono contributors"],
	["react-remove-scroll-bar", "2025 Anton Korzunov <thekashey@gmail.com>"],
	["drizzle-kit", "Drizzle Team"],
]);

function missingText({ name, license, author }) {
	if (license === "Apache-2.0") {
		return `${author?.name ?? author}\nApache License, Version 2.0 (see LICENSE).`;
	}
	if (license === "ISC" && ["split-ca", "saxes"].includes(name)) return `See ${name} (ISC) above.`;
	if (license === "Unlicense" && name === "postgres") return "See postgres (Postgres.js) above.";
	if (license === "MIT") {
		const holder = mitHolders.get(name);
		if (holder) return mit.replace(/^Copyright .*$/m, `Copyright (c) ${holder}`);
		// Native companions are published separately under the tool's own licence.
		if (name.startsWith("@esbuild/")) return "See esbuild (MIT) in this inventory.";
		if (name.startsWith("@rolldown/binding-")) return "See rolldown (MIT) in this inventory.";
	}
	throw new Error(`Missing licence text for ${name} (${license})`);
}

const licenceFile = /^(?:un)?licen[cs]e|^copying/i;
const noticeFile = /^(notice|authors|copyright|third.party)/i;
const packages = new Map();
function collect(dir) {
	const pkg = JSON.parse(read(join(dir, "package.json")));
	const id = `${pkg.name}@${pkg.version}`;
	if (packages.has(id)) return;
	const files = readdirSync(dir)
		.filter((file) => licenceFile.test(file) || noticeFile.test(file))
		.sort();
	const texts = files.map((file) => read(join(dir, file)));
	if (!files.some((file) => licenceFile.test(file))) {
		texts.push(missingText(pkg));
	}
	if (texts.includes("")) throw new Error(`Empty notice in ${id}`);
	packages.set(id, texts.join("\n\n"));
}

// Include the full production closure, not just dependencies left external by
// esbuild. Vite's helpers and Tailwind's CSS can also appear in the web output.
const inventory = execFileSync("pnpm", ["licenses", "list", "--prod", "--json"], {
	cwd: root,
	encoding: "utf8",
	maxBuffer: 16 * 1024 * 1024,
});
for (const group of Object.values(JSON.parse(inventory))) {
	for (const pkg of group) {
		for (const dir of pkg.paths) collect(dir);
		for (const version of pkg.versions) {
			const id = `${pkg.name}@${version}`;
			if (!packages.has(id)) throw new Error(`Missing installed package: ${id}`);
		}
	}
}
if (!packages.size) throw new Error("Empty production licence inventory");
for (const name of ["vite", "tailwindcss"]) collect(join(root, "apps/web/node_modules", name));

// Group byte-identical notices, preserving every package name and version.
const groups = new Map();
for (const id of [...packages.keys()].sort()) {
	const text = packages.get(id);
	if (!groups.has(text)) groups.set(text, []);
	groups.get(text).push(id);
}
console.log(`${source}\n\n## Installed dependency notices`);
for (const [text, ids] of groups) {
	console.log(`\n### ${ids.join(", ")}\n\n~~~~text\n${text}\n~~~~`);
}
