#!/usr/bin/env node
// Validates the user guides under docs/help and the strings of the Help UI.
//   - every guide has the front matter fields the Help UI reads, in the right shape
//   - slugs are unique, order numbers are unique within a section and move in steps of 10
//   - no em dash, en dash or emoji; the product name is {{app}}, never typed out
//   - no raw HTML, no H1, no skipped heading levels, every code block names its language
//   - relative links point to guides that exist (or are listed in the plan) and to real headings
//   - every guide in the plan exists, and help-links.ts only points to guides that exist
//   - the Help UI source (apps/web/src/features/help) contains no em dash or en dash either
// Usage: node scripts/check-help.mjs [--root <repo root>] [--strict]
// Problems exit with 1. Wording warnings (filler words) only fail with --strict.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	extractHeadings,
	extractLinks,
	forEachProseLine,
	parseFrontMatter,
	resolveLink,
} from "../apps/web/src/features/help/guide-text.ts";

/** The guides every installation ships. Writers may add more; none of these may be missing. */
export const PLAN = {
	"getting-started": [
		"welcome",
		"how-it-works",
		"requirements",
		"install-on-a-server",
		"first-login",
		"tour-of-the-app",
		"connect-your-first-server",
		"deploy-your-first-app",
		"add-a-domain",
		"update-the-software",
		"uninstall",
		"concepts",
		"glossary",
	],
	apps: [
		"deploy-from-an-image",
		"deploy-from-git",
		"deploy-from-a-zip",
		"deploy-with-compose",
		"one-click-templates",
		"environment-variables-and-secrets",
		"config-files",
		"domains-and-https",
		"redirects-and-basic-auth",
		"custom-certificates",
		"cloudflare-and-dns-providers",
		"ports-and-networking",
		"health-checks",
		"deploy-strategies-and-rollbacks",
		"safe-canary-deploys",
		"autoscaling-and-sleep",
		"scheduled-jobs",
		"logs-metrics-and-terminal",
		"databases",
		"backups-and-restore",
		"volumes",
		"preview-deployments",
		"move-clone-export",
	],
	operate: [
		"docker-servers",
		"kubernetes-clusters",
		"registries",
		"git-providers-and-webhooks",
		"backup-destinations",
		"notifications",
		"monitoring-and-requests",
		"uptime-and-status-pages",
		"users-roles-and-sso",
		"api-keys",
		"audit-log",
		"branding",
		"platform-backups",
		"security-checklist",
		"updates-and-releases",
		"troubleshooting",
		"faq",
	],
};

const SECTIONS = Object.keys(PLAN);
const FIELDS = ["title", "summary", "order", "tags", "audience"];
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FALLBACK_PRODUCT_NAME = "Berth";
const DASHES = /[\u2013\u2014]/gu;
const DASH_NAMES = { "\u2013": "en dash", "\u2014": "em dash" };
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const HTML_TAG = /<\/?[A-Za-z][^<>\n]*>|<!--/;
const AUTOLINK = /<(?:https?:\/\/|mailto:)[^<>\s]+>/g;
const HYPE_ERROR =
	/\b(seamless(?:ly)?|robust|powerful|leverag(?:e|es|ed|ing)|effortless(?:ly)?|simply)\b/i;
const HYPE_WARN = /\b(just|unlock(?:s|ed|ing)?)\b/i;
const UI_DIR = "apps/web/src/features/help";

const rel = (root, file) => relative(root, file).split(sep).join("/");

function* walk(dir, accept) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const full = join(dir, e.name);
		if (e.isDirectory()) yield* walk(full, accept);
		else if (e.isFile() && accept(e.name)) yield full;
	}
}

/** Text of a prose line with inline code, autolinks and link destinations blanked out. */
const proseOnly = (line) =>
	line
		.replace(/`[^`]*`/g, (m) => " ".repeat(m.length))
		.replace(AUTOLINK, (m) => " ".repeat(m.length))
		.replace(/\]\([^)]*\)/g, (m) => `]${" ".repeat(m.length - 1)}`);

function productNameFrom(root) {
	try {
		const src = readFileSync(join(root, "packages/shared/src/branding.ts"), "utf8");
		return /DEFAULT_PRODUCT_NAME\s*=\s*"([^"]+)"/.exec(src)?.[1] ?? FALLBACK_PRODUCT_NAME;
	} catch {
		return FALLBACK_PRODUCT_NAME;
	}
}

/** Reads every file under docs/help into `{ section, slug, file, rel, raw }`, flagging stray files. */
function collect(root, report) {
	const base = join(root, "docs/help");
	if (!existsSync(base)) {
		report.error("docs/help", 1, "the docs/help folder does not exist");
		return [];
	}
	const guides = [];
	for (const file of walk(base, () => true)) {
		const path = rel(root, file);
		const parts = rel(base, file).split("/");
		const [section, name] = parts;
		if (parts.length !== 2 || !file.endsWith(".md")) {
			report.error(
				path,
				1,
				"guides live at docs/help/<section>/<slug>.md and nothing else belongs here",
			);
			continue;
		}
		if (!SECTIONS.includes(section)) {
			report.error(path, 1, `unknown section folder "${section}" (use ${SECTIONS.join(", ")})`);
			continue;
		}
		const slug = name.slice(0, -".md".length);
		if (!KEBAB.test(slug)) {
			report.error(path, 1, `slug "${slug}" must be lowercase kebab-case`);
			continue;
		}
		guides.push({ section, slug, file, rel: path, raw: readFileSync(file, "utf8") });
	}
	return guides;
}

function checkFrontMatter(guide, parsed, report) {
	const at = (message) => report.error(guide.rel, 1, message);
	if (!parsed.found) {
		at("the file must start with a front matter block between --- lines");
		for (const issue of parsed.issues) at(issue);
		return;
	}
	for (const issue of parsed.issues) at(issue);
	const { data } = parsed;
	for (const key of Object.keys(data)) {
		if (!FIELDS.includes(key))
			at(`unknown front matter field "${key}" (allowed: ${FIELDS.join(", ")})`);
	}
	for (const key of FIELDS) {
		if (!(key in data)) at(`front matter is missing "${key}"`);
	}
	if ("title" in data && (typeof data.title !== "string" || data.title.trim() === "")) {
		at('"title" must be a short, non-empty text');
	}
	if ("summary" in data && (typeof data.summary !== "string" || data.summary.trim() === "")) {
		at('"summary" must be one sentence of text');
	}
	if ("order" in data) {
		const order = data.order;
		if (!Number.isInteger(order) || order <= 0 || order % 10 !== 0) {
			at('"order" must be a positive whole number in steps of 10 (10, 20, 30, ...)');
		}
	}
	if ("tags" in data) {
		const tags = data.tags;
		if (!Array.isArray(tags) || tags.length === 0)
			at('"tags" must be a list such as [install, server]');
		else if (tags.some((t) => !/^[a-z0-9]+(?:[ -][a-z0-9]+)*$/.test(t)))
			at('"tags" entries must be lowercase words (spaces and hyphens allowed)');
	}
	if ("audience" in data && (typeof data.audience !== "string" || data.audience.trim() === "")) {
		at('"audience" must be a word such as beginner');
	}
}

/** Characters and words that must not appear anywhere in the file. */
function checkText(guide, productName, report) {
	const lines = guide.raw.replace(/\r\n?/g, "\n").split("\n");
	lines.forEach((line, i) => {
		const n = i + 1;
		for (const dash of line.matchAll(DASHES)) {
			report.error(
				guide.rel,
				n,
				`${DASH_NAMES[dash[0]]} found; use a comma, period, colon or parentheses instead`,
				dash.index + 1,
			);
		}
		const emoji = /\p{Extended_Pictographic}/u.exec(line);
		if (emoji)
			report.error(guide.rel, n, "emoji found; guides use plain text only", emoji.index + 1);
		if (line.includes(productName)) {
			report.error(
				guide.rel,
				n,
				`the product name "${productName}" is typed out; write {{app}} instead`,
			);
		}
		for (const m of line.matchAll(/\{\{([^}]*)\}\}/g)) {
			if (m[1].trim() !== "app")
				report.error(guide.rel, n, `unknown placeholder ${m[0]}; only {{app}} is substituted`);
		}
	});
}

/** Rules that only apply outside fenced code. */
function checkProse(guide, parsed, report) {
	const offset = parsed.bodyStartLine;
	const at = (n, message, col) => report.error(guide.rel, offset + n, message, col);
	const warn = (n, message) => report.warn(guide.rel, offset + n, message);
	let first = true;
	let previous = "";
	forEachProseLine(parsed.body, (line, n) => {
		const prose = proseOnly(line);
		if (/^\s*$/.test(line)) {
			previous = "";
			return;
		}
		if (first && /^ {0,3}#{1,6}[ \t]/.test(line)) {
			at(n, "start with a short intro paragraph before the first heading");
		}
		first = false;
		if (HTML_TAG.test(prose))
			at(
				n,
				"raw HTML is not supported; use markdown (wrap placeholders such as <name> in backticks)",
			);
		if (/^\s*=+\s*$/.test(line) && previous !== "")
			at(n, "headings use # markers, and H1 is not allowed in the body");
		const bare = /^\s*>\s*(Tip|Note|Warning)\b\s*:/.exec(line);
		if (bare) at(n, `write the callout label in bold: > **${bare[1]}:** text`);
		const wcws = /\bWCWS\b/.exec(prose);
		if (wcws) at(n, "the product name is typed out; write {{app}} instead", wcws.index + 1);
		const hype = HYPE_ERROR.exec(prose);
		if (hype) at(n, `avoid the filler word "${hype[1]}"`, hype.index + 1);
		const soft = HYPE_WARN.exec(prose);
		if (soft) warn(n, `check the filler word "${soft[1]}"`);
		previous = line;
	});
	if (first) at(1, "the guide has no content after the front matter");
}

function checkFences(guide, parsed, report) {
	let open = null;
	parsed.body.split("\n").forEach((line, i) => {
		const m = FENCE.exec(line);
		if (!m) return;
		const n = parsed.bodyStartLine + i + 1;
		if (open === null) {
			open = { marker: m[1], line: n };
			if (m[2].trim() === "")
				report.error(guide.rel, n, "name the language of the code block, for example ```bash");
		} else if (
			m[1][0] === open.marker[0] &&
			m[1].length >= open.marker.length &&
			m[2].trim() === ""
		) {
			open = null;
		}
	});
	if (open) report.error(guide.rel, open.line, "this code block is never closed");
}

function checkHeadings(guide, parsed, report) {
	let last = 1;
	for (const h of extractHeadings(parsed.body)) {
		const n = parsed.bodyStartLine + h.line;
		if (h.depth === 1)
			report.error(
				guide.rel,
				n,
				"H1 is not used in the body; the title comes from the front matter",
			);
		else if (h.depth > last + 1)
			report.error(guide.rel, n, `heading level jumps from H${last} to H${h.depth}`);
		last = h.depth;
	}
}

function checkLinks(guide, parsed, index, report) {
	const own = new Set(extractHeadings(parsed.body).map((h) => h.id));
	for (const link of extractLinks(parsed.body)) {
		const n = parsed.bodyStartLine + link.line;
		const target = resolveLink(link.href, guide);
		if (target.kind === "broken") {
			report.error(
				guide.rel,
				n,
				`link "${link.href}" must be a guide (../section/slug.md), a console path starting with /, or an https address`,
			);
		} else if (target.kind === "anchor") {
			if (!own.has(target.hash))
				report.error(
					guide.rel,
					n,
					`link "${link.href}" points to a heading that does not exist in this guide`,
				);
		} else if (target.kind === "guide") {
			const path = `${target.section}/${target.slug}`;
			const found = index.get(path);
			const planned = PLAN[target.section]?.includes(target.slug) ?? false;
			if (!found && !planned) {
				report.error(
					guide.rel,
					n,
					`link "${link.href}" points to a guide that does not exist and is not in the plan`,
				);
			} else if (found && target.hash !== "" && !found.ids.has(target.hash)) {
				report.error(
					guide.rel,
					n,
					`link "${link.href}" points to a heading that does not exist in ${path}`,
				);
			}
		}
	}
}

function checkHelpLinks(root, index, report) {
	const file = join(root, UI_DIR, "help-links.ts");
	if (!existsSync(file)) return;
	readFileSync(file, "utf8")
		.split("\n")
		.forEach((line, i) => {
			for (const m of line.matchAll(/"((?:getting-started|apps|operate)\/[a-z0-9-]+)"/g)) {
				const [section, slug] = m[1].split("/");
				const planned = PLAN[section]?.includes(slug) ?? false;
				if (!index.has(m[1]) && !planned) {
					report.error(
						rel(root, file),
						i + 1,
						`${m[1]} is not a guide that exists or is in the plan`,
					);
				}
			}
		});
}

function checkUiStrings(root, report) {
	let files = 0;
	for (const file of walk(join(root, UI_DIR), (name) => /\.(?:ts|tsx)$/.test(name))) {
		files++;
		readFileSync(file, "utf8")
			.split("\n")
			.forEach((line, i) => {
				for (const dash of line.matchAll(DASHES)) {
					report.error(
						rel(root, file),
						i + 1,
						`${DASH_NAMES[dash[0]]} found in the Help UI; use a comma, period, colon or parentheses`,
						dash.index + 1,
					);
				}
			});
	}
	return files;
}

/** Runs every check. Returns the problems and some counts; prints nothing. */
export function checkHelp(root) {
	const errors = [];
	const warnings = [];
	const report = {
		error: (file, line, message, col) => errors.push({ file, line, col, message }),
		warn: (file, line, message) => warnings.push({ file, line, message }),
	};
	const productName = productNameFrom(root);
	const guides = collect(root, report);
	const index = new Map();
	const bySlug = new Map();
	const orders = new Map();

	for (const guide of guides) {
		const parsed = parseFrontMatter(guide.raw);
		guide.parsed = parsed;
		const path = `${guide.section}/${guide.slug}`;
		index.set(path, { ids: new Set(extractHeadings(parsed.body).map((h) => h.id)) });
		const clash = bySlug.get(guide.slug);
		if (clash) report.error(guide.rel, 1, `slug "${guide.slug}" is already used by ${clash}`);
		else bySlug.set(guide.slug, guide.rel);
		const order = parsed.data.order;
		if (Number.isInteger(order)) {
			const key = `${guide.section}:${order}`;
			const other = orders.get(key);
			if (other)
				report.error(
					guide.rel,
					1,
					`order ${order} is already used by ${other} in the same section`,
				);
			else orders.set(key, guide.rel);
		}
	}
	for (const guide of guides) {
		const { parsed } = guide;
		checkFrontMatter(guide, parsed, report);
		checkText(guide, productName, report);
		checkProse(guide, parsed, report);
		checkFences(guide, parsed, report);
		checkHeadings(guide, parsed, report);
		checkLinks(guide, parsed, index, report);
	}
	for (const [section, slugs] of Object.entries(PLAN)) {
		for (const slug of slugs) {
			if (!index.has(`${section}/${slug}`)) {
				report.error(
					`docs/help/${section}/${slug}.md`,
					1,
					"this guide is in the plan but the file is missing",
				);
			}
		}
	}
	checkHelpLinks(root, index, report);
	const uiFiles = checkUiStrings(root, report);
	return { errors, warnings, guides: guides.length, uiFiles };
}

function main() {
	const args = process.argv.slice(2);
	const i = args.indexOf("--root");
	const root =
		i >= 0 && args[i + 1] ? args[i + 1] : join(dirname(fileURLToPath(import.meta.url)), "..");
	const strict = args.includes("--strict");
	const { errors, warnings, guides, uiFiles } = checkHelp(root);
	const show = (kind, p) => {
		const where = `${p.file}:${p.line}${p.col ? `:${p.col}` : ""}`;
		process.stderr.write(`${where}  ${kind}  ${p.message}\n`);
	};
	for (const p of errors) show("error", p);
	for (const p of warnings) show("warning", p);
	const failed = errors.length > 0 || (strict && warnings.length > 0);
	const summary = `${guides} guides, ${uiFiles} Help UI files, ${errors.length} error(s), ${warnings.length} warning(s)`;
	if (failed) {
		process.stderr.write(`help:check: ${summary}\n`);
		process.exitCode = 1;
	} else {
		process.stdout.write(`help:check: ok (${summary})\n`);
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
