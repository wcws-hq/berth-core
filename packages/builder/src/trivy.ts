import { createWriteStream } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	isLocalImage,
	type Op,
	type RegistryAuth,
	type ScanResult,
	ScanResultSchema,
	type SeverityCounts,
	VULN_FINDINGS_MAX,
	type VulnFinding,
	type VulnScanResult,
	VulnScanResultSchema,
} from "@wcws/shared";
import type Docker from "dockerode";
import { pack as tarPack } from "tar-fs";
import { z } from "zod";
import { demuxContainerOutput, ensureImage, getDocker, isNotFound, textWritable } from "./docker";
import { isLocalRegistry, parseImageRef } from "./imageref";
import { getLimits } from "./limits";
import { abortable, LogSink, makeScrubber, withDeadline } from "./util";

const log = getLogger("builder");

/** Trivy 0.58.2, pinned by multi-arch manifest digest. */
export const TRIVY_IMAGE =
	"aquasec/trivy@sha256:665030f4d33a82c1e8d9d5e0453365842236723c1ee5cc3becca698268e66a56";
export const TRIVY_CACHE_VOLUME = "wcws-trivy-cache";
export const DOCKER_DESKTOP_HOST = "host.docker.internal";
const SCAN_TIMEOUT_SEC = 600;
const TRIVY_INTERNAL_TIMEOUT = "8m";
const MAX_REPORT_BYTES = 128 * 1024 * 1024;
/** A report of a few thousand findings is a few MiB; this is generous and still safe to hold in memory. */
const MAX_VULN_REPORT_BYTES = 32 * 1024 * 1024;
/** Images larger than this, as the engine measures them, are not exported for a scan. */
const MAX_EXPORT_BYTES = 3 * 1024 ** 3;
const TOP_FINDINGS = 50;
const STDERR_TAIL_LINES = 4;
const SCAN_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;

const SEVERITIES = ["critical", "high", "medium", "low"] as const;
type Severity = (typeof SEVERITIES)[number];
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

const TrivyVulnerability = z.object({
	VulnerabilityID: z.string(),
	PkgName: z.string().default(""),
	InstalledVersion: z.string().optional(),
	FixedVersion: z.string().optional(),
	Severity: z.string().default("UNKNOWN"),
	Title: z.string().optional(),
});
const TrivyReport = z.object({
	Results: z.array(z.object({ Vulnerabilities: z.array(TrivyVulnerability).nullish() })).nullish(),
});
const TrivyVersion = z.object({
	VulnerabilityDB: z.object({ UpdatedAt: z.string() }).nullish(),
});

function asSeverity(value: string): Severity | undefined {
	const lower = value.toLowerCase();
	return (SEVERITIES as readonly string[]).includes(lower) ? (lower as Severity) : undefined;
}

const orNull = (value: string | undefined, max: number): string | null =>
	value ? value.slice(0, max) : null;

/**
 * Every known finding of a `trivy image --format json` report, each vulnerability once per package and version, most
 * severe first and fixable before unfixable. Counts are over all of them. UNKNOWN carries no policy meaning: it is
 * neither counted nor listed.
 */
function readFindings(json: string): {
	counts: SeverityCounts;
	fixable: SeverityCounts;
	findings: VulnFinding[];
} {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		throw new AppError("RUNTIME_ERROR", "the scanner returned output that is not valid JSON");
	}
	const parsed = TrivyReport.safeParse(raw);
	if (!parsed.success) {
		throw new AppError("RUNTIME_ERROR", "the scanner returned an unexpected report format");
	}

	const counts: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
	const fixable: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
	const seen = new Set<string>();
	const findings: VulnFinding[] = [];
	for (const result of parsed.data.Results ?? []) {
		for (const v of result.Vulnerabilities ?? []) {
			const severity = asSeverity(v.Severity);
			if (severity === undefined) continue;
			const key = `${v.VulnerabilityID}|${v.PkgName}|${v.InstalledVersion ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			counts[severity]++;
			if (v.FixedVersion) fixable[severity]++;
			findings.push({
				id: v.VulnerabilityID.slice(0, 100),
				pkg: v.PkgName.slice(0, 200),
				installedVersion: orNull(v.InstalledVersion, 200),
				fixedVersion: orNull(v.FixedVersion, 200),
				severity,
				title: (v.Title ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
			});
		}
	}
	findings.sort(
		(a, b) =>
			SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
			Number(b.fixedVersion !== null) - Number(a.fixedVersion !== null) ||
			a.id.localeCompare(b.id) ||
			a.pkg.localeCompare(b.pkg),
	);
	return { counts, fixable, findings };
}

/** Parses `trivy image --format json` output into the counts and top findings a deployment scan stores. */
export function parseTrivyReport(json: string): ScanResult {
	const { counts, findings } = readFindings(json);
	return ScanResultSchema.parse({
		...counts,
		top: findings.slice(0, TOP_FINDINGS).map((f) => ({
			id: f.id,
			pkg: f.pkg,
			severity: f.severity,
			...(f.fixedVersion ? { fixedVersion: f.fixedVersion } : {}),
		})),
	});
}

/** Parses the same output into what a vulnerability scan of a running image answers: counts, fixable counts and the most severe findings. */
export function parseVulnReport(json: string, dbUpdatedAt: string | null): VulnScanResult {
	const { counts, fixable, findings } = readFindings(json);
	return VulnScanResultSchema.parse({
		counts,
		fixable,
		findings: findings.slice(0, VULN_FINDINGS_MAX),
		dbUpdatedAt,
	});
}

export type ScanTarget = {
	/** Reference as seen from inside the scanner container; for an archive, the path of the image tar. */
	reference: string;
	/** True when the registry is reached over plain HTTP via the host loopback. */
	plainHttp: boolean;
	/** True when the image is exported from this node's engine and scanned from a tar file. */
	fromArchive?: boolean;
};

/** Where the exported image of a local scan is mounted inside the scanner container. */
const ARCHIVE_DIR = "/input";
const ARCHIVE_NAME = "image.tar";

/**
 * The scanner runs in its own container, where `localhost` is the container
 * itself. Local registries are therefore addressed through Docker Desktop's
 * host alias instead. An image built on this node is in no registry, so it is
 * exported from the engine and scanned from the tar file.
 */
export function scanTarget(image: string): ScanTarget {
	if (isLocalImage(image)) {
		return {
			reference: `${ARCHIVE_DIR}/${ARCHIVE_NAME}`,
			plainHttp: false,
			fromArchive: true,
		};
	}
	const ref = parseImageRef(image);
	if (!isLocalRegistry(ref.registry)) return { reference: image, plainHttp: false };
	const port = ref.registry.split(":")[1];
	const host = port ? `${DOCKER_DESKTOP_HOST}:${port}` : DOCKER_DESKTOP_HOST;
	return { reference: `${host}${image.slice(ref.registry.length)}`, plainHttp: true };
}

/**
 * Container definition for one scan: unprivileged, read-only root, all
 * capabilities dropped, no Docker socket, only the named cache volume mounted.
 * Registry credentials go through the environment, never argv.
 */
export function scanContainerOptions(
	target: ScanTarget,
	auth: RegistryAuth | undefined,
	pidsLimit: number,
): Docker.ContainerCreateOptions {
	// DB downloads are hundreds of MB: keep temp files on the cache volume (disk), not in RAM-backed tmpfs.
	const env = ["TRIVY_NO_PROGRESS=true", "TRIVY_DISABLE_TELEMETRY=true", "TMPDIR=/cache"];
	if (auth) env.push(`TRIVY_USERNAME=${auth.username}`, `TRIVY_PASSWORD=${auth.password}`);
	if (target.plainHttp) env.push("TRIVY_NON_SSL=true");
	return {
		Image: TRIVY_IMAGE,
		Cmd: [
			"image",
			"--format",
			"json",
			"--quiet",
			"--scanners",
			"vuln",
			...(target.fromArchive ? [] : ["--image-src", "remote"]),
			"--cache-dir",
			"/cache",
			"--timeout",
			TRIVY_INTERNAL_TIMEOUT,
			...(target.fromArchive ? ["--input"] : []),
			target.reference,
		],
		Env: env,
		Labels: { "wcws.io/tool": "trivy" },
		HostConfig: {
			Privileged: false,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges"],
			ReadonlyRootfs: true,
			Tmpfs: { "/tmp": "rw,noexec,nosuid,size=256m" },
			Mounts: [{ Type: "volume", Source: TRIVY_CACHE_VOLUME, Target: "/cache" }],
			// A bare container path is an anonymous volume: it holds the exported image and goes with the container.
			...(target.fromArchive ? { Binds: [ARCHIVE_DIR] } : {}),
			ExtraHosts: [`${DOCKER_DESKTOP_HOST}:host-gateway`],
			Memory: SCAN_MEMORY_BYTES,
			MemorySwap: SCAN_MEMORY_BYTES,
			PidsLimit: pidsLimit,
		},
	};
}

/**
 * Writes the image from this node's engine to `image.tar` in a fresh temp directory and returns the
 * directory. An image built on this node is in no registry, so this is the only way to read it.
 */
async function exportImageArchive(
	docker: Docker,
	ref: string,
	signal: AbortSignal,
): Promise<string> {
	const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), "wcws-scan-"));
	try {
		const stream = await docker.getImage(ref).get();
		await pipeline(stream, createWriteStream(path.join(dir, ARCHIVE_NAME)), { signal });
		return dir;
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		if (isNotFound(error)) {
			throw new AppError(
				"RUNTIME_ERROR",
				"the image is no longer on this node, so it cannot be scanned",
			);
		}
		throw error;
	}
}

/** An exported image sits on the node's disk twice for a moment (the archive and its copy in the scanner), so a huge one is refused up front. */
async function assertExportable(docker: Docker, ref: string, maxBytes: number): Promise<void> {
	let size: number;
	try {
		size = (await docker.getImage(ref).inspect()).Size;
	} catch (error) {
		if (isNotFound(error)) {
			throw new AppError(
				"RUNTIME_ERROR",
				"the image is no longer on this node, so it cannot be scanned",
			);
		}
		throw error;
	}
	if (size > maxBytes) {
		throw new AppError(
			"RUNTIME_ERROR",
			`the image is ${(size / 1024 ** 3).toFixed(1)} GiB, which is more than the ${Math.round(maxBytes / 1024 ** 3)} GiB a scan handles`,
		);
	}
}

/** Trivy's vulnerability DB lives in one shared cache volume and cannot be opened by two scans at once. */
let scanQueue: Promise<unknown> = Promise.resolve();

function enqueueScan<T>(job: () => Promise<T>): Promise<T> {
	const run = scanQueue.then(job);
	scanQueue = run.catch(() => undefined);
	return run;
}

type ScannerRun = { stdout: Buffer; exitCode: number; overflow: boolean };

/**
 * Runs one scanner container to its end and returns what it printed. Output past `maxStdoutBytes` is not kept and the
 * container is killed, so the caller sees `overflow` instead of a cut-off report. `archiveDir` holds `image.tar`, which
 * is copied into the container before it starts. The container and its anonymous volume are always removed.
 */
async function runScannerContainer(
	docker: Docker,
	options: Docker.ContainerCreateOptions,
	run: {
		archiveDir?: string;
		maxStdoutBytes: number;
		signal: AbortSignal;
		onStderr: (text: string) => void;
	},
): Promise<ScannerRun> {
	const container = await docker.createContainer(options);
	try {
		if (run.archiveDir) {
			await container.putArchive(
				tarPack(run.archiveDir, {
					entries: [ARCHIVE_NAME],
					// The agent's umask makes the export 0600 and owned by the agent, which the scanner (all capabilities
					// dropped, so no DAC override) cannot open. Same normalisation as the build context.
					map(header) {
						header.uid = 0;
						header.gid = 0;
						header.mode |= 0o444;
						return header;
					},
				}),
				{ path: ARCHIVE_DIR },
			);
		}
		const chunks: Buffer[] = [];
		let bytes = 0;
		const stdout = new Writable({
			write(chunk: Buffer, _encoding, done) {
				const before = bytes;
				bytes += chunk.length;
				if (bytes <= run.maxStdoutBytes) chunks.push(chunk);
				else if (before <= run.maxStdoutBytes) void container.kill().catch(() => undefined);
				done();
			},
		});
		await container.start();
		const logs = await container.logs({ follow: true, stdout: true, stderr: true });
		const pump = demuxContainerOutput(docker, logs, stdout, textWritable(run.onStderr));
		const { StatusCode } = await abortable(container.wait(), run.signal);
		await abortable(pump, run.signal);
		return {
			stdout: Buffer.concat(chunks),
			exitCode: StatusCode,
			overflow: bytes > run.maxStdoutBytes,
		};
	} finally {
		// `v` also drops the anonymous volume that held the exported image.
		await container.remove({ force: true, v: true }).catch(() => undefined);
	}
}

type ScanContext = { docker: Docker; signal: AbortSignal; pidsLimit: number };

type ScanJob<T> = {
	/** For logs only; never holds a secret. */
	image: string;
	target: ScanTarget;
	auth?: RegistryAuth;
	/** Engine reference (name or id) to write to an archive first, for a scan of an image from this node's engine. */
	exportRef?: string;
	/** Largest image, as the engine measures it, that may be exported. Without it there is no limit. */
	exportMaxBytes?: number;
	maxReportBytes: number;
	/** Turns the report into the answer. Runs inside the scan's time limit and its place in the queue. */
	finish(report: string, ctx: ScanContext): Promise<T>;
};

async function runTrivy<T>(job: ScanJob<T>): Promise<T> {
	const limits = getLimits();
	const deadline = withDeadline(undefined, SCAN_TIMEOUT_SEC, "image scan");
	const scrub = makeScrubber([job.auth?.password]);
	const stderrTail: string[] = [];
	const sink = new LogSink(
		(line) => {
			stderrTail.push(line);
			if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
			log.debug({ line }, "trivy");
		},
		scrub,
		limits.maxLogBytes,
		limits.maxLogLineChars,
	);
	const docker = getDocker();
	let exportDir: string | undefined;

	try {
		await ensureImage(docker, TRIVY_IMAGE, sink, deadline.signal);
		stderrTail.length = 0;
		await docker.createVolume({
			Name: TRIVY_CACHE_VOLUME,
			Labels: { "wcws.io/managed": "true", "wcws.io/tool": "trivy" },
		});
		if (job.exportRef) {
			if (job.exportMaxBytes !== undefined) {
				await assertExportable(docker, job.exportRef, job.exportMaxBytes);
			}
			exportDir = await exportImageArchive(docker, job.exportRef, deadline.signal);
		}
		const result = await runScannerContainer(
			docker,
			scanContainerOptions(job.target, job.auth, limits.pidsLimit),
			{
				...(exportDir ? { archiveDir: exportDir } : {}),
				maxStdoutBytes: job.maxReportBytes,
				signal: deadline.signal,
				onStderr: (text) => sink.write(text),
			},
		);
		sink.flush();
		if (result.overflow) {
			throw new AppError(
				"RUNTIME_ERROR",
				`the scanner report is larger than ${Math.round(job.maxReportBytes / (1024 * 1024))} MiB, which is more than Berth reads`,
			);
		}
		if (result.exitCode !== 0) {
			const tail = stderrTail.join(" | ");
			throw new AppError(
				"RUNTIME_ERROR",
				`image scan failed (scanner exit code ${result.exitCode})${tail ? `: ${tail}` : ""}`,
			);
		}
		return await job.finish(result.stdout.toString("utf8"), {
			docker,
			signal: deadline.signal,
			pidsLimit: limits.pidsLimit,
		});
	} catch (error) {
		const failure = deadline.classify(error);
		log.warn(
			{ image: scrub(job.image), code: failure.code, reason: failure.message },
			"image scan failed",
		);
		throw failure;
	} finally {
		if (exportDir) await rm(exportDir, { recursive: true, force: true });
	}
}

/** Scans an image with Trivy (a pushed one, or one built on this node), run as an unprivileged container without the Docker socket. */
export function scanImage(op: Extract<Op, { kind: "image.scan" }>): Promise<ScanResult> {
	return enqueueScan(() =>
		runTrivy({
			image: op.image,
			target: scanTarget(op.image),
			auth: op.pullAuth,
			...(isLocalImage(op.image) ? { exportRef: op.image } : {}),
			maxReportBytes: MAX_REPORT_BYTES,
			finish: async (report) => parseTrivyReport(report),
		}),
	);
}

/**
 * Reads when the scanner's vulnerability database was built, from `trivy version`. The database is a nice-to-know next
 * to the findings, so a failure here is logged and answered with null instead of failing a scan that succeeded.
 */
async function readDbDate(ctx: ScanContext): Promise<string | null> {
	const base = scanContainerOptions({ reference: "", plainHttp: false }, undefined, ctx.pidsLimit);
	try {
		const run = await runScannerContainer(
			ctx.docker,
			{ ...base, Cmd: ["--cache-dir", "/cache", "version", "--format", "json"] },
			{ maxStdoutBytes: 64 * 1024, signal: ctx.signal, onStderr: () => undefined },
		);
		if (run.exitCode !== 0 || run.overflow) return null;
		const parsed = TrivyVersion.safeParse(JSON.parse(run.stdout.toString("utf8")));
		const updated = parsed.success ? parsed.data.VulnerabilityDB?.UpdatedAt : undefined;
		const at = updated ? new Date(updated) : undefined;
		return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
	} catch (error) {
		if (ctx.signal.aborted) throw error;
		log.warn({ err: error }, "could not read the scanner database date");
		return null;
	}
}

/**
 * Scans an image from this node's own engine for known vulnerabilities: the image is written to an archive and the
 * scanner reads that, so it needs neither the Docker socket nor registry access nor credentials. `imageId` is the
 * engine's id of the image a container runs. The report is read through a size cap and a report over it fails the scan.
 */
export function scanLocalImage(imageId: string, image: string): Promise<VulnScanResult> {
	return enqueueScan(() =>
		runTrivy({
			image,
			target: { reference: `${ARCHIVE_DIR}/${ARCHIVE_NAME}`, plainHttp: false, fromArchive: true },
			exportRef: imageId,
			exportMaxBytes: MAX_EXPORT_BYTES,
			maxReportBytes: MAX_VULN_REPORT_BYTES,
			finish: async (report, ctx) => parseVulnReport(report, await readDbDate(ctx)),
		}),
	);
}
