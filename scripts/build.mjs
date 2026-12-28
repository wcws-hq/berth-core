#!/usr/bin/env node
// Bundles the Node apps into single ESM files and builds the web app.
// Workspace packages ship TypeScript source, so they are bundled in; third-party
// packages stay external and resolve from node_modules at runtime.
//
//   node scripts/build.mjs             development bundles: readable, with source maps
//   node scripts/build.mjs --release   what ships: minified, no source maps, third-party licence comments kept at the
//                                      end of each bundle, the product notice at the top (docs/RELEASING.md)
//   node scripts/build.mjs --release --protect
//                                      same, and the API and CLI are compiled to V8 bytecode (main.jsc) behind a small
//                                      main.mjs loader, so no JavaScript source ships for them. Run it with the same
//                                      Node binary that will run the result: bytecode only loads on that exact version.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const apps = ["api", "agent", "cli"];
const release = process.argv.includes("--release");
const protect = release && process.argv.includes("--protect");
// The agent runs on the operator's host with its own pinned Node, so only apps that run in the image are compiled.
const compiled = new Set(["api", "cli"]);
const productNotice =
	"/*! Berth core. Copyright 2026 Sohaib Khan. Apache-2.0. See LICENSE, NOTICE and THIRD_PARTY_NOTICES.md. */";

function externalsFor(app) {
	const pkg = JSON.parse(readFileSync(join(root, "apps", app, "package.json"), "utf8"));
	const deps = Object.keys({ ...pkg.dependencies });
	return deps.filter((d) => !d.startsWith("@wcws/"));
}

async function buildBytecode(app, entry, common) {
	const dist = join(root, "apps", app, "dist");
	await build({
		...common,
		entryPoints: [entry],
		outfile: join(dist, "core.cjs"),
		format: "cjs",
		// Most third-party packages here are ES modules only. As CommonJS externals their default import breaks, so they are
		// bundled in too (and compiled with the rest). Only the optional native extras stay out.
		external: ["pino-pretty", "cpu-features", "bufferutil", "utf-8-validate"],
		// Bytecode cannot run import() (no loader callback), so esbuild turns every dynamic import into a require().
		supported: { "dynamic-import": false },
		// CommonJS has no import.meta; the compiled file sits next to main.mjs, so its own path gives the same answer.
		define: { "import.meta.url": "__berthMetaUrl" },
		banner: {
			js: `const __berthMetaUrl = require("node:url").pathToFileURL(__filename).href;`,
		},
	});
	const { compileFile } = createRequire(join(root, "apps", "api", "package.json"))("bytenode");
	await compileFile({
		filename: join(dist, "core.cjs"),
		output: join(dist, "main.jsc"),
		compileAsModule: true,
	});
	writeFileSync(
		join(dist, "main.mjs"),
		[
			`${productNotice}`,
			`import { createRequire } from "node:module";`,
			`const require = createRequire(import.meta.url);`,
			`require("bytenode");`,
			`require("./main.jsc");`,
			``,
		].join("\n"),
	);
}

for (const app of apps) {
	const entry = join(root, "apps", app, "src", "main.ts");
	if (!existsSync(entry)) {
		console.log(`skip ${app}: no src/main.ts`);
		continue;
	}
	const common = {
		bundle: true,
		platform: "node",
		target: "node24",
		sourcemap: !release,
		minify: release,
		// Minifying renames identifiers only; keepNames preserves function and class names that code or logs may read.
		keepNames: release,
		// Third-party packages bundled in keep their licence comments, collected at the end of the file.
		legalComments: "eof",
		external: [...externalsFor(app), "pino-pretty", "cpu-features", "bufferutil", "utf-8-validate"],
		logLevel: "info",
	};
	if (protect && compiled.has(app)) {
		await buildBytecode(app, entry, common);
		console.log(`built apps/${app}/dist/main.jsc (bytecode) and its main.mjs loader`);
		continue;
	}
	await build({
		...common,
		entryPoints: [entry],
		outfile: join(root, "apps", app, "dist", "main.mjs"),
		format: "esm",
		banner: {
			// Bundled CommonJS dependencies (ssh2 via dockerode) expect require, __dirname and __filename.
			js: [
				...(release ? [productNotice] : []),
				"import { createRequire as __cr } from 'node:module';",
				"import { fileURLToPath as __fu } from 'node:url';",
				"import { dirname as __dn } from 'node:path';",
				"const require = __cr(import.meta.url);",
				"const __filename = __fu(import.meta.url);",
				"const __dirname = __dn(__filename);",
			].join(" "),
		},
	});
	console.log(`built apps/${app}/dist/main.mjs`);
}

const web = spawnSync("pnpm", ["--filter", "@wcws/web", "build"], { cwd: root, stdio: "inherit" });
if (web.status !== 0) process.exit(web.status ?? 1);

if (release) {
	// Keep the notices accessible alongside browser assets as well as inside both packages.
	const notices = spawnSync(process.execPath, ["scripts/package-notices.mjs"], {
		cwd: root,
		stdio: ["ignore", "pipe", "inherit"],
		maxBuffer: 16 * 1024 * 1024,
	});
	if (notices.error) throw notices.error;
	if (notices.status !== 0) process.exit(notices.status ?? 1);
	writeFileSync(join(root, "apps/web/dist/THIRD_PARTY_NOTICES.md"), notices.stdout);

	// A release must carry no source maps, whichever step could have produced one.
	const maps = ["api", "agent", "cli", "web"].flatMap((app) => {
		const dist = join(root, "apps", app, "dist");
		return existsSync(dist)
			? readdirSync(dist, { recursive: true })
					.filter((f) => String(f).endsWith(".map"))
					.map((f) => join(dist, String(f)))
			: [];
	});
	if (maps.length > 0) {
		console.error(
			`release build contains source maps (build from a clean tree):\n${maps.join("\n")}`,
		);
		process.exit(1);
	}
}
