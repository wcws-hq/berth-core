import { AppError } from "@wcws/shared";
import type { OutboundFetch } from "../../safe-fetch";
import { fetchRepositoryFile, type ProviderCreds, parseRepoPath } from "./providers";

type RepoKind =
	| "dockerfile"
	| "node"
	| "python"
	| "go"
	| "ruby"
	| "php"
	| "rust"
	| "java"
	| "static";

/** What the files at the root of a repository say about how to build and run it. */
export type RepoInspection =
	| {
			detected: true;
			kind: RepoKind;
			/** The build type of the service spec that fits: a Dockerfile, automatic detection, or a plain static site. */
			build: "dockerfile" | "nixpacks" | "static";
			/** A framework worth naming ("Next.js"), or null. */
			framework: string | null;
			/** The port the app listens on, from `EXPOSE` or the static site server, or null when the files do not say. */
			port: number | null;
			/** The root files that were found and decided the answer. */
			files: string[];
	  }
	| {
			detected: false;
			/** Why nothing was detected, in a sentence that can be shown as is. */
			reason: string;
	  };

/** Port of the static site server the builder serves a plain site with. */
const STATIC_SITE_PORT = 8080;

/** Marker files of the languages Nixpacks builds without a Dockerfile, in the order they are tried. */
const LANGUAGE_FILES: readonly { file: string; kind: RepoKind }[] = [
	{ file: "requirements.txt", kind: "python" },
	{ file: "pyproject.toml", kind: "python" },
	{ file: "go.mod", kind: "go" },
	{ file: "Gemfile", kind: "ruby" },
	{ file: "composer.json", kind: "php" },
	{ file: "Cargo.toml", kind: "rust" },
	{ file: "pom.xml", kind: "java" },
	{ file: "build.gradle", kind: "java" },
];

/** Dependencies of package.json that name a framework, most specific first. */
const NODE_FRAMEWORKS: readonly { dependency: string; name: string }[] = [
	{ dependency: "next", name: "Next.js" },
	{ dependency: "nuxt", name: "Nuxt" },
	{ dependency: "@sveltejs/kit", name: "SvelteKit" },
	{ dependency: "astro", name: "Astro" },
	{ dependency: "@remix-run/node", name: "Remix" },
	{ dependency: "@nestjs/core", name: "NestJS" },
	{ dependency: "fastify", name: "Fastify" },
	{ dependency: "express", name: "Express" },
	{ dependency: "react-scripts", name: "Create React App" },
	{ dependency: "vite", name: "Vite" },
];

/**
 * The port a Dockerfile declares. The last `EXPOSE` wins, because the final stage of a multi-stage build is the
 * image that runs, and the first port of that line is used. A port written as a variable is not a port.
 */
export function parseExposedPort(dockerfile: string): number | null {
	let port: number | null = null;
	for (const raw of dockerfile.split(/\r?\n/)) {
		const match = /^\s*EXPOSE\s+(.+?)\s*$/i.exec(raw);
		if (!match?.[1]) continue;
		const first = match[1].split(/\s+/)[0] ?? "";
		const digits = /^(\d{1,5})(?:\/(?:tcp|udp))?$/i.exec(first);
		const n = digits?.[1] ? Number(digits[1]) : Number.NaN;
		if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
	}
	return port;
}

function nodeFramework(packageJson: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(packageJson);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const record = parsed as Record<string, unknown>;
	const names = new Set<string>();
	for (const key of ["dependencies", "devDependencies"]) {
		const section = record[key];
		if (typeof section === "object" && section !== null) {
			for (const name of Object.keys(section)) names.add(name);
		}
	}
	return NODE_FRAMEWORKS.find((f) => names.has(f.dependency))?.name ?? null;
}

type Reader = (path: string) => Promise<string | null>;

/** One root file, or null when the repository has none. Any other failure (token, network) is thrown. */
function readerFor(
	creds: ProviderCreds,
	repository: string,
	ref: string,
	fetcher: OutboundFetch | undefined,
): Reader {
	return async (path) => {
		try {
			return await fetchRepositoryFile(creds, repository, ref, path, fetcher);
		} catch (e) {
			if (e instanceof AppError && e.code === "NOT_FOUND") return null;
			throw e;
		}
	};
}

/**
 * Looks at the root of a repository through the provider and says how to build it. A Dockerfile decides
 * everything and gives the port. Without one, a package.json or another language marker means Nixpacks can build
 * it, and a lone index.html means a static site. Reads only root files, a handful of small requests.
 * A provider that cannot be read (a generic server, a rejected token) is a "not detected", never a failure,
 * so the flow can fall back to its default.
 */
export async function inspectRepository(
	creds: ProviderCreds,
	repository: string,
	ref: string,
	fetcher?: OutboundFetch,
): Promise<RepoInspection> {
	// a malformed repository is a bad request, not a repository that cannot be read
	parseRepoPath(repository);
	const read = readerFor(creds, repository, ref, fetcher);
	try {
		const dockerfile = await read("Dockerfile");
		if (dockerfile !== null) {
			return {
				detected: true,
				kind: "dockerfile",
				build: "dockerfile",
				framework: null,
				port: parseExposedPort(dockerfile),
				files: ["Dockerfile"],
			};
		}
		const packageJson = await read("package.json");
		if (packageJson !== null) {
			return {
				detected: true,
				kind: "node",
				build: "nixpacks",
				framework: nodeFramework(packageJson),
				port: null,
				files: ["package.json"],
			};
		}
		const others = await Promise.all(
			[...LANGUAGE_FILES.map((l) => l.file), "index.html"].map(
				async (file) => [file, await read(file)] as const,
			),
		);
		const hit = others.find(([, content]) => content !== null);
		if (!hit) {
			return {
				detected: false,
				reason: "No Dockerfile, package.json or other known file at the top of the repository.",
			};
		}
		const [file] = hit;
		if (file === "index.html") {
			return {
				detected: true,
				kind: "static",
				build: "static",
				framework: null,
				port: STATIC_SITE_PORT,
				files: [file],
			};
		}
		const kind = LANGUAGE_FILES.find((l) => l.file === file)?.kind ?? "node";
		return { detected: true, kind, build: "nixpacks", framework: null, port: null, files: [file] };
	} catch (e) {
		if (e instanceof AppError) {
			return {
				detected: false,
				reason:
					e.code === "BAD_REQUEST"
						? "The Git provider could not be read for this repository."
						: e.message,
			};
		}
		throw e;
	}
}
