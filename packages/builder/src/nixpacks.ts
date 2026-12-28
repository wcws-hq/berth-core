import { AppError } from "@wcws/shared";
import type Docker from "dockerode";
import { extract } from "tar-fs";
import { type DockerIgnore, packContext, packFiles, planContext } from "./context";
import { demuxContainerOutput, engineBuild, imageExists, isNotFound, textWritable } from "./docker";
import { getLimits } from "./limits";
import { abortable, type LogSink } from "./util";

/**
 * Nixpacks publishes no CLI container image (ghcr.io/railwayapp/nixpacks is the
 * Nix base image used inside generated Dockerfiles). We therefore build a tiny
 * local tool image from the official release tarball, verified against a
 * pinned SHA-256, and run it through the Engine API.
 */
const NIXPACKS_VERSION = "1.41.0";
export const NIXPACKS_TOOL_IMAGE = `wcws-nixpacks:${NIXPACKS_VERSION}`;
const NIXPACKS_TOOL_BASE = "alpine:3.20";

const RELEASES: Record<string, { triple: string; sha256: string }> = {
	aarch64: {
		triple: "aarch64-unknown-linux-musl",
		sha256: "912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39",
	},
	x86_64: {
		triple: "x86_64-unknown-linux-musl",
		sha256: "0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6",
	},
};

const ARCH_ALIASES: Record<string, string> = { arm64: "aarch64", amd64: "x86_64" };

/** Dockerfile that installs the pinned release for the daemon architecture. */
export function nixpacksToolDockerfile(arch: string): string {
	const release = RELEASES[ARCH_ALIASES[arch] ?? arch];
	if (!release) {
		throw new AppError("RUNTIME_ERROR", `nixpacks builds are not supported on ${arch} nodes`);
	}
	const url = `https://github.com/railwayapp/nixpacks/releases/download/v${NIXPACKS_VERSION}/nixpacks-v${NIXPACKS_VERSION}-${release.triple}.tar.gz`;
	return [
		`FROM ${NIXPACKS_TOOL_BASE}`,
		`RUN wget -q -O /tmp/nixpacks.tar.gz ${url} \\`,
		` && echo "${release.sha256}  /tmp/nixpacks.tar.gz" | sha256sum -c - \\`,
		" && tar -xzf /tmp/nixpacks.tar.gz -C /usr/local/bin nixpacks \\",
		" && rm /tmp/nixpacks.tar.gz",
		'ENTRYPOINT ["/usr/local/bin/nixpacks"]',
		"",
	].join("\n");
}

/** `--no-cache` omits BuildKit-only cache mounts so the classic build API can run the generated Dockerfile. */
export const NIXPACKS_ARGV = ["build", "/app", "--out", "/out", "--no-cache"] as const;
export const NIXPACKS_DOCKERFILE = ".nixpacks/Dockerfile";

export type NixpacksContext = {
	docker: Docker;
	/** Checkout root the plan is generated for; `.nixpacks/` is written into it. */
	root: string;
	ignore: DockerIgnore;
	signal: AbortSignal;
	sink: LogSink;
};

async function ensureToolImage(docker: Docker, sink: LogSink, signal: AbortSignal): Promise<void> {
	if (await imageExists(docker, NIXPACKS_TOOL_IMAGE)) return;
	const info = await docker.info();
	const arch = typeof info.Architecture === "string" ? info.Architecture : "";
	const dockerfile = nixpacksToolDockerfile(arch);
	sink.line(`Preparing nixpacks ${NIXPACKS_VERSION} tool image`);
	try {
		await engineBuild(docker, {
			context: packFiles([{ name: "Dockerfile", content: dockerfile }]),
			tag: NIXPACKS_TOOL_IMAGE,
			dockerfile: "Dockerfile",
			buildArgs: {},
			labels: { "wcws.io/tool": "nixpacks" },
			signal,
			sink,
		});
	} catch (error) {
		if (signal.aborted) throw error;
		const reason = error instanceof AppError ? error.message : "unknown error";
		throw new AppError(
			"RUNTIME_ERROR",
			`the nixpacks tool image could not be prepared; the node needs access to Docker Hub and github.com (${reason})`,
		);
	}
}

/**
 * Runs nixpacks in a locked-down container (no network, no capabilities, memory
 * capped) against a copy of the source, and writes the generated `.nixpacks/`
 * plan (Dockerfile and assets) into `root`.
 */
export async function generateNixpacksPlan(ctx: NixpacksContext): Promise<void> {
	const limits = getLimits();
	const { docker, signal, sink } = ctx;
	await ensureToolImage(docker, sink, signal);
	sink.line("Detecting project type with nixpacks");

	const plan = await planContext({
		root: ctx.root,
		start: ctx.root,
		ignore: ctx.ignore,
		always: [],
	});
	const container = await docker.createContainer({
		Image: NIXPACKS_TOOL_IMAGE,
		Cmd: [...NIXPACKS_ARGV],
		Labels: { "wcws.io/tool": "nixpacks" },
		Env: ["NO_COLOR=1"],
		HostConfig: {
			NetworkMode: "none",
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges"],
			Memory: 1024 * 1024 * 1024,
			MemorySwap: 1024 * 1024 * 1024,
			PidsLimit: limits.pidsLimit,
			NanoCpus: 1_000_000_000,
			Privileged: false,
		},
	});
	try {
		await container.putArchive(
			packContext({ dir: ctx.root, entries: plan.entries, prefix: "app" }),
			{ path: "/" },
		);
		await container.start();
		const logs = await container.logs({ follow: true, stdout: true, stderr: true });
		const output = textWritable((text) => sink.write(text));
		const pump = demuxContainerOutput(docker, logs, output, output);
		const { StatusCode } = await abortable(container.wait(), signal);
		await abortable(pump, signal);
		sink.flush();
		if (StatusCode !== 0) {
			throw new AppError(
				"BAD_REQUEST",
				"nixpacks could not detect how to build this project; add a Dockerfile or a nixpacks.toml",
			);
		}
		const archive = await container.getArchive({ path: "/out/.nixpacks" });
		await extractPlan(archive, ctx.root, signal);
		sink.line("nixpacks plan generated");
	} catch (error) {
		if (isNotFound(error)) {
			throw new AppError("RUNTIME_ERROR", "nixpacks did not produce a build plan");
		}
		throw error;
	} finally {
		await container.remove({ force: true }).catch(() => undefined);
	}
}

/**
 * Extracts only regular files and directories: a symlink or device in the
 * archive would let generated content point outside the checkout.
 */
async function extractPlan(
	archive: NodeJS.ReadableStream,
	dest: string,
	signal: AbortSignal,
): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const unpack = extract(dest, {
		ignore: (_name, header) =>
			header !== undefined && header.type !== "file" && header.type !== "directory",
	});
	unpack.once("finish", resolve);
	unpack.once("error", reject);
	archive.once("error", reject);
	archive.pipe(unpack);
	await abortable(promise, signal);
}
