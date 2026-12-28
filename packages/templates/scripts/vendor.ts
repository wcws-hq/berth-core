/**
 * Vendors a curated set of Dokploy blueprints (https://github.com/Dokploy/templates, MIT) at a pinned
 * commit into `vendor/`. Every candidate is run through the real converter first; candidates that use
 * constructs the platform cannot run faithfully are recorded in `vendor/SKIPPED.md` with the converter's
 * reason instead of being vendored.
 *
 * Usage: pnpm --filter @wcws/templates vendor
 */
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { buildTemplate } from "../src/convert";

const UPSTREAM_REPO = "Dokploy/templates";
const UPSTREAM_COMMIT = "145076b142cfd885ef46a0815386bcc36f57da2f";

/** Ordered by preference: every candidate that converts cleanly is vendored. */
const CANDIDATES = [
	// analytics
	"plausible",
	"umami",
	"ackee",
	"matomo",
	"posthog",
	"openpanel",
	// automation and low-code
	"n8n",
	"activepieces",
	"nocodb",
	"baserow",
	"teable",
	"flowise",
	"langflow",
	// monitoring and status
	"uptime-kuma",
	"grafana",
	"prometheus",
	"gatus",
	"beszel",
	"healthchecks",
	"openstatus",
	// cms and publishing
	"ghost",
	"wordpress",
	"directus",
	"strapi",
	"bookstack",
	"wikijs",
	"docmost",
	"outline",
	// storage and files
	"minio",
	"filebrowser",
	"syncthing",
	"nextcloud-aio",
	// auth, vault and secrets
	"vaultwarden",
	"vault",
	"openbao",
	"keycloak",
	"authentik",
	"authelia",
	"infisical",
	"logto",
	"zitadel",
	"passbolt",
	// database admin tools
	"adminer",
	"pgadmin",
	"phpmyadmin",
	"metabase",
	"superset",
	// dev tools
	"forgejo",
	"gitea-postgres",
	"gitea-sqlite",
	"code-server",
	"hoppscotch",
	"it-tools",
	"excalidraw",
	"drawio",
	"shlink",
	"mailpit",
	// productivity and misc
	"memos",
	"linkwarden",
	"freshrss",
	"pocketbase",
	"gotify",
	"ntfy",
	"listmonk",
	"vikunja",
	"homepage",
	"glance",
	"rallly",
	"searxng",
	"calcom",
	"open-webui",
	"supabase",
	"homarr",
	// more candidates, kept when they convert cleanly
	"gitea-mysql",
	"mattermost",
	"rocketchat",
	"immich",
	"jellyfin",
	"navidrome",
	"paperless-ngx",
	"focalboard",
	"twenty",
	"formbricks",
	"typebot",
	"casdoor",
	"homebox",
	"anythingllm",
	"otterwiki",
	"tolgee",
	"mailcatcher-ng",
] as const;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor");
const RAW = `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${UPSTREAM_COMMIT}`;
const MAX_LOGO_BYTES = 48 * 1024;
const LOGO_MIME: Record<string, string> = {
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

const UpstreamMetaSchema = z.object({
	id: z.string(),
	name: z.string(),
	version: z.string(),
	description: z.string(),
	logo: z.string().nullish(),
	links: z.record(z.string(), z.string()).default({}),
	tags: z.array(z.string()).default([]),
});

async function fetchBytes(path: string): Promise<Uint8Array | null> {
	const res = await fetch(`${RAW}/${path}`, { signal: AbortSignal.timeout(30_000) });
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`GET ${path} failed: HTTP ${res.status}`);
	return new Uint8Array(await res.arrayBuffer());
}

async function fetchText(path: string): Promise<string> {
	const bytes = await fetchBytes(path);
	if (!bytes) throw new Error(`${path} does not exist upstream at ${UPSTREAM_COMMIT}`);
	return new TextDecoder().decode(bytes);
}

/** Deterministic randomness so vendoring is reproducible. */
function seededRandom(): () => Uint8Array {
	let counter = 0;
	return () => createHash("sha256").update(`vendor-check-${counter++}`).digest();
}

type Vendored = {
	id: string;
	meta: z.infer<typeof UpstreamMetaSchema>;
	metaJson: string;
	compose: string;
	toml: string;
	logoFile: string | null;
	logoBytes: Uint8Array | null;
};
type Skipped = { id: string; reason: string };

async function fetchCandidate(id: string): Promise<Vendored | Skipped> {
	const base = `blueprints/${id}`;
	const metaText = await fetchBytes(`${base}/meta.json`);
	if (!metaText) return { id, reason: "does not exist upstream at the pinned commit" };
	const metaJson = new TextDecoder().decode(metaText);
	const meta = UpstreamMetaSchema.parse(JSON.parse(metaJson));
	if (meta.id !== id) throw new Error(`${id}: meta.json id mismatch (${meta.id})`);
	const compose = await fetchText(`${base}/docker-compose.yml`);
	const toml = await fetchText(`${base}/template.toml`);
	try {
		buildTemplate(
			{ id, compose, toml },
			{
				projectSlug: "vendor-check",
				nodeId: "nod_check",
				random: seededRandom(),
				now: () => new Date(0),
			},
		);
	} catch (e) {
		return { id, reason: e instanceof Error ? e.message : String(e) };
	}
	const logoFile = meta.logo ?? null;
	const logoBytes = logoFile ? await fetchBytes(`${base}/${logoFile}`) : null;
	return { id, meta, metaJson, compose, toml, logoFile: logoBytes ? logoFile : null, logoBytes };
}

function logoDataUri(v: Vendored): string | null {
	if (!v.logoFile || !v.logoBytes || v.logoBytes.length > MAX_LOGO_BYTES) return null;
	const mime = LOGO_MIME[v.logoFile.split(".").pop()?.toLowerCase() ?? ""];
	if (!mime) return null;
	return `data:${mime};base64,${Buffer.from(v.logoBytes).toString("base64")}`;
}

function skippedMarkdown(skipped: Skipped[]): string {
	const lines = [
		"# Skipped templates",
		"",
		`Candidates from ${UPSTREAM_REPO} @ ${UPSTREAM_COMMIT.slice(0, 12)} that were not vendored, with the reason reported by the converter.`,
		"Generated by `scripts/vendor.ts`; do not edit by hand.",
		"",
		"| Template | Reason |",
		"|---|---|",
		...skipped.map((s) => `| ${s.id} | ${s.reason.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`),
		"",
	];
	return lines.join("\n");
}

async function main(): Promise<void> {
	const license = await fetchText("LICENSE");
	const results: Array<Vendored | Skipped> = [];
	// Sequential on purpose: ~100 small requests, and GitHub raw rate-limits bursts.
	for (const id of CANDIDATES) {
		results.push(await fetchCandidate(id));
		process.stdout.write(".");
	}
	process.stdout.write("\n");
	const vendored = results.filter((r): r is Vendored => "compose" in r);
	const skipped = results.filter((r): r is Skipped => "reason" in r);

	await rm(ROOT, { recursive: true, force: true });
	await mkdir(ROOT, { recursive: true });
	const catalog: Record<string, unknown> = {};
	for (const v of vendored) {
		const dir = join(ROOT, v.id);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "docker-compose.yml"), v.compose);
		await writeFile(join(dir, "template.toml"), v.toml);
		await writeFile(join(dir, "meta.json"), v.metaJson);
		if (v.logoFile && v.logoBytes) await writeFile(join(dir, v.logoFile), v.logoBytes);
		catalog[v.id] = {
			meta: {
				id: v.id,
				name: v.meta.name,
				description: v.meta.description,
				version: v.meta.version,
				tags: v.meta.tags,
				links: v.meta.links,
				logo: logoDataUri(v),
			},
			compose: v.compose,
			toml: v.toml,
		};
	}
	await writeFile(join(ROOT, "LICENSE"), license);
	await writeFile(
		join(ROOT, "NOTICE"),
		[
			"The templates in this directory are vendored from https://github.com/Dokploy/templates",
			"(MIT licence, see LICENSE in this directory).",
			"",
			`Pinned commit: ${UPSTREAM_COMMIT}`,
			"",
			"Files are copied unmodified (docker-compose.yml, template.toml, meta.json, logo).",
			"vendor/catalog.json is generated from them by scripts/vendor.ts for runtime use without network access.",
			"",
		].join("\n"),
	);
	await writeFile(join(ROOT, "SKIPPED.md"), skippedMarkdown(skipped));
	await writeFile(
		join(ROOT, "catalog.json"),
		`${JSON.stringify({ upstream: UPSTREAM_REPO, commit: UPSTREAM_COMMIT, templates: catalog }, null, "\t")}\n`,
	);
	process.stdout.write(`vendored ${vendored.length}, skipped ${skipped.length}\n`);
	process.stdout.write(`${vendored.map((v) => v.id).join(" ")}\n`);
}

await main();
