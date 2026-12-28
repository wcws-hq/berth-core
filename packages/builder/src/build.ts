import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import { AppError, isLocalImage, LOCAL_IMAGE_PREFIX, type Op, type UploadRef } from "@wcws/shared";
import { packContext, planContext, readDockerIgnore } from "./context";
import { engineBuild, enginePush, getDocker } from "./docker";
import {
	cloneRepo,
	displayRepoUrl,
	resolveInside,
	tokenVariants,
	validateGitRef,
	validateRepoUrl,
} from "./git";
import { type ImageRef, normalizeRegistryHost, parseImageRef } from "./imageref";
import { getLimits } from "./limits";
import { generateNixpacksPlan, NIXPACKS_DOCKERFILE } from "./nixpacks";
import { STATIC_SITE_DIR, staticContextFiles } from "./static-site";
import { LogSink, makeScrubber, withDeadline } from "./util";

const log = getLogger("builder");

/** Build args shorter than this are not scrubbed from logs: they would mangle unrelated text. */
const MIN_SCRUBBED_ARG_LENGTH = 8;

export type BuildOp = Extract<Op, { kind: "build.run" }>;
export type BuildHooks = {
	onLog(line: string): void;
	signal: AbortSignal;
	/** Permits `file://` repositories. Tests only. */
	allowFileUrls?: boolean;
	/**
	 * Fetches an uploaded source and extracts it, safely, into the empty directory `dest`. The agent provides it
	 * (download over its mTLS channel, digest check, extraction limits); a build with an upload needs it.
	 */
	provideUpload?: (upload: UploadRef, dest: string, signal: AbortSignal) => Promise<void>;
};
export type BuildResult = { imageRef: string; digest: string; sizeBytes: number };

type PreparedContext = {
	context: Readable;
	dockerfile: string;
	buildArgs: Record<string, string>;
	target?: string;
};

function toPosix(p: string): string {
	return p.split(path.sep).join("/");
}

async function requireKind(
	target: string,
	kind: "file" | "directory",
	what: string,
): Promise<void> {
	const info = await stat(target);
	if (kind === "file" ? !info.isFile() : !info.isDirectory()) {
		throw new AppError("BAD_REQUEST", `${what} must be a ${kind}`);
	}
}

async function prepareContext(
	op: BuildOp,
	root: string,
	args: { signal: AbortSignal; sink: LogSink },
): Promise<PreparedContext> {
	const ignore = await readDockerIgnore(root);
	switch (op.build.type) {
		case "dockerfile": {
			const dockerfile = await resolveInside(root, op.build.dockerfilePath, "Dockerfile path");
			await requireKind(dockerfile, "file", "Dockerfile path");
			const rel = toPosix(path.relative(root, dockerfile));
			const plan = await planContext({ root, start: root, ignore, always: [rel, ".dockerignore"] });
			return {
				context: packContext({ dir: root, entries: plan.entries }),
				dockerfile: rel,
				buildArgs: dockerfileBuildArgs(op, op.build),
				...(op.build.target === undefined ? {} : { target: op.build.target }),
			};
		}
		case "static": {
			const publish = await resolveInside(root, op.build.publishDir, "publish directory");
			await requireKind(publish, "directory", "publish directory");
			const plan = await planContext({ root, start: publish, ignore, always: [] });
			if (plan.entries.length === 0) {
				throw new AppError("BAD_REQUEST", "the publish directory has no files to serve");
			}
			return {
				context: packContext({
					dir: publish,
					entries: plan.entries,
					prefix: STATIC_SITE_DIR,
					extras: staticContextFiles(),
				}),
				dockerfile: "Dockerfile",
				buildArgs: {},
			};
		}
		case "nixpacks": {
			await generateNixpacksPlan({
				docker: getDocker(),
				root,
				ignore,
				signal: args.signal,
				sink: args.sink,
			});
			const plan = await planContext({ root, start: root, ignore, always: [".nixpacks"] });
			return {
				// The user's .dockerignore was applied above; the daemon must not re-apply it to generated assets.
				context: packContext({
					dir: root,
					entries: plan.entries.filter((e) => e !== ".dockerignore"),
				}),
				dockerfile: NIXPACKS_DOCKERFILE,
				buildArgs: {},
			};
		}
	}
}

/** Plain arguments plus the resolved secret arguments of a dockerfile build. A name given twice is refused. */
function dockerfileBuildArgs(
	op: BuildOp,
	build: Extract<BuildOp["build"], { type: "dockerfile" }>,
): Record<string, string> {
	const secrets = op.secretArgs ?? {};
	for (const name of Object.keys(secrets)) {
		if (name in build.args) {
			throw new AppError(
				"BAD_REQUEST",
				`build argument ${name} is set both as plain and as secret`,
			);
		}
	}
	return { ...build.args, ...secrets };
}

function validateImageTarget(op: BuildOp): ImageRef & { tag: string } {
	const image = parseImageRef(op.imageRef);
	if (image.digest) {
		throw new AppError("BAD_REQUEST", "the target image reference must use a tag, not a digest");
	}
	if (op.localOnly) {
		if (!isLocalImage(op.imageRef)) {
			throw new AppError(
				"BAD_REQUEST",
				`a local build must target an image under ${LOCAL_IMAGE_PREFIX}`,
			);
		}
		if (op.pushAuth) {
			throw new AppError(
				"BAD_REQUEST",
				"a local build is not pushed, so it takes no registry credentials",
			);
		}
	} else if (isLocalImage(op.imageRef)) {
		throw new AppError(
			"BAD_REQUEST",
			"an image named for this node only cannot be pushed to a registry",
		);
	}
	if (
		op.pushAuth &&
		normalizeRegistryHost(op.pushAuth.server) !== normalizeRegistryHost(image.registry)
	) {
		throw new AppError(
			"BAD_REQUEST",
			"registry credentials are for a different registry than the image",
		);
	}
	return { ...image, tag: image.tag ?? "latest" };
}

type Source = { dir: string; labels: Record<string, string> };

/** The source tree in `workDir`: a git clone, or an uploaded archive the agent fetched and extracted. */
async function obtainSource(
	op: BuildOp,
	hooks: BuildHooks,
	git: { url: URL; ref: string } | null,
	env: { workDir: string; signal: AbortSignal; sink: LogSink; scrub: (s: string) => string },
): Promise<Source> {
	const { workDir, signal, sink, scrub } = env;
	if (git) {
		const checkout = await cloneRepo({
			url: git.url,
			ref: git.ref,
			token: op.gitToken,
			workDir,
			signal,
			allowFileUrls: hooks.allowFileUrls ?? false,
			onLine: (line) => sink.line(line),
			scrub,
		});
		return {
			dir: checkout.dir,
			labels: {
				"org.opencontainers.image.source": displayRepoUrl(git.url),
				"org.opencontainers.image.revision": checkout.commit,
				"wcws.io/source-repo": displayRepoUrl(git.url),
				"wcws.io/source-ref": git.ref,
				"wcws.io/source-commit": checkout.commit,
			},
		};
	}
	if (!op.upload || !hooks.provideUpload) {
		throw new AppError("BAD_REQUEST", "this node cannot fetch an uploaded source");
	}
	const dir = path.join(workDir, "upload");
	await mkdir(dir, { mode: 0o700 });
	sink.line("Downloading the uploaded source");
	await hooks.provideUpload(op.upload, dir, signal);
	sink.line("Uploaded source extracted");
	return { dir, labels: { "wcws.io/source-upload": op.upload.sha256 } };
}

/**
 * Gets the source (a git clone or an uploaded archive), builds the image through the Docker Engine API,
 * pushes it and returns the digest-pinned reference. Every log line is scrubbed
 * of credentials before it reaches `hooks.onLog`.
 */
export async function runBuild(op: BuildOp, hooks: BuildHooks): Promise<BuildResult> {
	const limits = getLimits();
	const git =
		op.repoUrl === undefined
			? null
			: {
					url: validateRepoUrl(op.repoUrl, { allowFileUrls: hooks.allowFileUrls ?? false }),
					ref: validateGitRef(op.ref ?? ""),
				};
	const image = validateImageTarget(op);

	const deadline = withDeadline(hooks.signal, op.timeoutSec, "build");
	const buildArgValues = op.build.type === "dockerfile" ? Object.values(op.build.args) : [];
	const scrub = makeScrubber(
		[
			...(git ? tokenVariants(git.url, op.gitToken) : []),
			op.pushAuth?.password,
			...buildArgValues.filter((v) => v.length >= MIN_SCRUBBED_ARG_LENGTH),
		],
		// Build-time secrets are redacted whatever their length.
		Object.values(op.secretArgs ?? {}),
	);
	const sink = new LogSink(hooks.onLog, scrub, limits.maxLogBytes, limits.maxLogLineChars);
	const docker = getDocker();
	const workDir = await mkdtemp(path.join(await realpath(os.tmpdir()), "wcws-build-"));
	let context: Readable | undefined;

	try {
		try {
			await docker.ping();
		} catch {
			throw new AppError("RUNTIME_ERROR", "the container engine is not reachable on this node");
		}
		log.info(
			{
				buildId: op.buildId,
				source: git ? displayRepoUrl(git.url) : "upload",
				ref: git?.ref,
				type: op.build.type,
			},
			"build started",
		);

		const source = await obtainSource(op, hooks, git, {
			workDir,
			signal: deadline.signal,
			sink,
			scrub,
		});
		const root = await resolveInside(source.dir, op.rootDir, "root directory");
		await requireKind(root, "directory", "root directory");

		const prepared = await prepareContext(op, root, { signal: deadline.signal, sink });
		context = prepared.context;
		const tagRef = `${image.name}:${image.tag}`;
		sink.line(`Building ${tagRef} (${op.build.type})`);
		await engineBuild(docker, {
			context: prepared.context,
			tag: tagRef,
			dockerfile: prepared.dockerfile,
			buildArgs: prepared.buildArgs,
			...(op.noCache ? { noCache: true } : {}),
			...(prepared.target === undefined ? {} : { target: prepared.target }),
			labels: {
				...source.labels,
				"wcws.io/managed": "true",
				"wcws.io/build-id": op.buildId,
				"wcws.io/build-type": op.build.type,
			},
			signal: deadline.signal,
			sink,
		});
		deadline.signal.throwIfAborted();

		const inspected = await docker.getImage(tagRef).inspect();
		if (op.localOnly) {
			sink.line(`Built ${tagRef} on this node (not pushed)`);
			log.info(
				{ buildId: op.buildId, imageRef: tagRef, sizeBytes: inspected.Size },
				"build finished",
			);
			return { imageRef: tagRef, digest: inspected.Id, sizeBytes: inspected.Size };
		}
		sink.line(`Pushing ${tagRef}`);
		const digest = await enginePush(docker, {
			name: image.name,
			tag: image.tag,
			auth: op.pushAuth,
			signal: deadline.signal,
			sink,
		});
		const imageRef = `${image.name}@${digest}`;
		sink.line(`Pushed ${imageRef}`);
		log.info({ buildId: op.buildId, imageRef, sizeBytes: inspected.Size }, "build finished");
		return { imageRef, digest, sizeBytes: inspected.Size };
	} catch (error) {
		sink.flush();
		const failure = deadline.classify(error);
		log.warn(
			{
				buildId: op.buildId,
				code: failure.code,
				reason: scrub(failure.message),
				cause: scrub(String(failure.details?.cause ?? "")),
			},
			"build failed",
		);
		throw failure;
	} finally {
		context?.destroy();
		await rm(workDir, { recursive: true, force: true });
	}
}
