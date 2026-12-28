import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AppError, type Op, ScanResultSchema } from "@wcws/shared";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runBuild, scanImage } from "../src";
import { demuxContainerOutput, ensureImage, textWritable } from "../src/docker";
import { TRIVY_CACHE_VOLUME } from "../src/trivy";
import { LogSink } from "../src/util";

type BuildOp = Extract<Op, { kind: "build.run" }>;

const exec = promisify(execFile);
const docker = new Docker();
const TEST_LABEL = "wcws.io/test";
const TEST_LABEL_VALUE = "builder-integration";
const TOKEN = `ghp_${"t".repeat(43)}`;
const SUFFIX = randomBytes(4).toString("hex");

async function detect(): Promise<{ available: boolean; reason: string }> {
	try {
		await Promise.race([
			docker.ping(),
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("ping timed out")), 5000).unref(),
			),
		]);
		await exec("git", ["--version"]);
		return { available: true, reason: "" };
	} catch (error) {
		return { available: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

const { available, reason } = await detect();
if (!available) {
	console.warn(`builder integration tests skipped: Docker or git is unavailable (${reason})`);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec(
		"git",
		[
			"-c",
			"user.name=Berth Test",
			"-c",
			"user.email=test@wcws.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
	);
	return stdout.trim();
}

async function write(root: string, rel: string, content: string): Promise<void> {
	const abs = path.join(root, rel);
	await mkdir(path.dirname(abs), { recursive: true });
	await writeFile(abs, content);
}

async function listBuildTempDirs(): Promise<string[]> {
	const base = await realpath(os.tmpdir());
	return (await readdir(base)).filter((n) => n.startsWith("wcws-build-")).sort();
}

async function runContainer(image: string, opts: { ports?: boolean } = {}) {
	const container = await docker.createContainer({
		Image: image,
		Labels: { [TEST_LABEL]: TEST_LABEL_VALUE },
		HostConfig: opts.ports
			? { PortBindings: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] } }
			: undefined,
	});
	await container.start();
	return container;
}

async function runToCompletion(image: string): Promise<string> {
	const container = await runContainer(image);
	try {
		const logs = await container.logs({ follow: true, stdout: true, stderr: true });
		let out = "";
		const writer = textWritable((t) => {
			out += t;
		});
		const pump = demuxContainerOutput(docker, logs, writer, writer);
		await container.wait();
		await pump;
		return out;
	} finally {
		await container.remove({ force: true });
	}
}

describe.skipIf(!available)("builder integration (Docker + git + local registry)", () => {
	let work: string;
	let repoDir: string;
	let repoUrl: string;
	let headSha: string;
	let registry: Docker.Container;
	let registryPort: number;
	let host: string;
	const tempDirsBefore: Promise<string[]> = listBuildTempDirs();

	async function pickFreePort(): Promise<number> {
		for (let attempt = 0; attempt < 50; attempt++) {
			const port = 20_000 + Math.floor(Math.random() * 10_000);
			const free = await new Promise<boolean>((resolve) => {
				const probe = net.createServer();
				probe.once("error", () => resolve(false));
				probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
			});
			if (free) return port;
		}
		throw new Error("no free port found for the test registry");
	}

	beforeAll(async () => {
		work = await realpath(await mkdtemp(path.join(os.tmpdir(), "wcws-builder-it-")));
		repoDir = path.join(work, "repo");
		await mkdir(repoDir);
		await git(repoDir, "init", "--quiet", "-b", "main");
		await write(
			repoDir,
			"Dockerfile",
			[
				"FROM alpine:3.20",
				"ARG GREETING=default-greeting",
				'RUN echo "$GREETING" > /greeting',
				"COPY . /ctx/",
				'CMD ["sh", "-c", "ls -A /ctx; cat /greeting"]',
				"",
			].join("\n"),
		);
		await write(repoDir, "app.txt", "application payload\n");
		await write(repoDir, "ignored.txt", "must not reach the image\n");
		await write(repoDir, ".dockerignore", "ignored.txt\n");
		await write(repoDir, "public/index.html", "<!doctype html><h1>wcws static</h1>\n");
		await write(repoDir, "public/.secret", "do not serve\n");
		await write(
			repoDir,
			"apps/web/Dockerfile",
			'FROM alpine:3.20\nCOPY marker /marker\nCMD ["cat", "/marker"]\n',
		);
		await write(repoDir, "apps/web/marker", "marker-from-subdirectory\n");
		await write(repoDir, "fixtures/broken.Dockerfile", "FROM alpine:3.20\nRUN exit 7\n");
		await write(repoDir, "fixtures/slow-cancel.Dockerfile", "FROM alpine:3.20\nRUN sleep 117\n");
		await write(repoDir, "fixtures/slow-timeout.Dockerfile", "FROM alpine:3.20\nRUN sleep 118\n");
		await symlink("/tmp", path.join(repoDir, "escape"));
		await git(repoDir, "add", "-A");
		await git(repoDir, "commit", "--quiet", "-m", "fixture");
		await git(repoDir, "tag", "v1");
		await git(repoDir, "branch", "feature");
		headSha = await git(repoDir, "rev-parse", "HEAD");
		repoUrl = `file://${repoDir}`;

		const quiet = new LogSink(
			() => undefined,
			(s) => s,
			1_000_000,
			1000,
		);
		await ensureImage(docker, "registry:2", quiet, AbortSignal.timeout(120_000));
		// Docker Desktop only mirrors published ports below the ephemeral range into the VM, where the
		// daemon performs pushes; a daemon-allocated random port is unreachable for `docker push`.
		registryPort = await pickFreePort();
		registry = await docker.createContainer({
			Image: "registry:2",
			name: `wcws-test-registry-${SUFFIX}`,
			Labels: { [TEST_LABEL]: TEST_LABEL_VALUE },
			HostConfig: {
				PortBindings: { "5000/tcp": [{ HostIp: "127.0.0.1", HostPort: String(registryPort) }] },
			},
		});
		await registry.start();
		host = `localhost:${registryPort}`;
		await vi.waitFor(
			async () => {
				const res = await fetch(`http://127.0.0.1:${registryPort}/v2/`);
				expect(res.status).toBe(200);
			},
			{ timeout: 20_000, interval: 250 },
		);
	}, 180_000);

	afterAll(async () => {
		const failures: string[] = [];
		const tryDo = async (what: string, fn: () => Promise<unknown>) => {
			try {
				await fn();
			} catch (error) {
				failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		await tryDo("containers", async () => {
			const leftovers = await docker.listContainers({
				all: true,
				filters: { label: [`${TEST_LABEL}=${TEST_LABEL_VALUE}`] },
			});
			for (const c of leftovers) await docker.getContainer(c.Id).remove({ force: true, v: true });
		});
		await tryDo("images", async () => {
			const images = await docker.listImages({
				filters: { reference: [`localhost:${registryPort}/wcws-test/*`] },
			});
			for (const img of images) await docker.getImage(img.Id).remove({ force: true });
		});
		await tryDo("workdir", () => rm(work, { recursive: true, force: true }));
		if (failures.length > 0) throw new Error(`cleanup failed: ${failures.join("; ")}`);
	}, 120_000);

	function makeOp(overrides: Partial<BuildOp> & { tag?: string } = {}): BuildOp {
		const { tag = `t-${randomBytes(3).toString("hex")}`, ...rest } = overrides;
		return {
			kind: "build.run",
			buildId: `build-${randomBytes(3).toString("hex")}`,
			repoUrl,
			ref: "main",
			rootDir: ".",
			build: { type: "dockerfile", dockerfilePath: "Dockerfile", args: {} },
			imageRef: `${host}/wcws-test/app:${tag}`,
			timeoutSec: 240,
			...rest,
		};
	}

	function collect() {
		const lines: string[] = [];
		return {
			lines,
			hooks: {
				onLog: (l: string) => lines.push(l),
				signal: new AbortController().signal,
				allowFileUrls: true,
			},
		};
	}

	async function registryDigest(repo: string, reference: string): Promise<string | null> {
		const res = await fetch(`http://127.0.0.1:${registryPort}/v2/${repo}/manifests/${reference}`, {
			method: "HEAD",
			headers: {
				Accept: [
					"application/vnd.oci.image.index.v1+json",
					"application/vnd.docker.distribution.manifest.list.v2+json",
					"application/vnd.oci.image.manifest.v1+json",
					"application/vnd.docker.distribution.manifest.v2+json",
				].join(", "),
			},
		});
		return res.headers.get("docker-content-digest");
	}

	async function expectRejection(promise: Promise<unknown>): Promise<AppError> {
		const error = await promise.then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(AppError);
		return error as AppError;
	}

	it("builds a Dockerfile repository, pushes it and returns the digest the registry reports", async () => {
		const { lines, hooks } = collect();
		const op = makeOp({
			tag: "main-1",
			gitToken: TOKEN,
			build: {
				type: "dockerfile",
				dockerfilePath: "Dockerfile",
				args: { GREETING: "hello-from-build-arg" },
			},
		});
		const result = await runBuild(op, hooks);

		expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(result.imageRef).toBe(`${host}/wcws-test/app@${result.digest}`);
		expect(result.sizeBytes).toBeGreaterThan(1_000_000);
		expect(await registryDigest("wcws-test/app", "main-1")).toBe(result.digest);
		expect(await registryDigest("wcws-test/app", result.digest)).toBe(result.digest);

		const joined = lines.join("\n");
		expect(joined).not.toContain(TOKEN);
		expect(joined).toContain("Fetching main from file:///local-repository");
		expect(joined).toContain(`Checked out commit ${headSha.slice(0, 12)}`);
		expect(joined).toMatch(/Step 1\/\d+ : FROM alpine:3.20/);
		expect(joined).toContain(`Pushed ${result.imageRef}`);

		const labels = (await docker.getImage(`${host}/wcws-test/app:main-1`).inspect()).Config.Labels;
		expect(labels["wcws.io/source-commit"]).toBe(headSha);
		expect(labels["org.opencontainers.image.revision"]).toBe(headSha);
		expect(labels["wcws.io/source-ref"]).toBe("main");
		expect(labels["wcws.io/source-repo"]).toBe("file:///local-repository");
		expect(labels["wcws.io/build-id"]).toBe(op.buildId);
		expect(JSON.stringify(labels)).not.toContain(repoDir);

		// the image really reflects build args, .dockerignore and the .git removal
		const output = await runToCompletion(`${host}/wcws-test/app:main-1`);
		expect(output).toContain("hello-from-build-arg");
		expect(output).toContain("app.txt");
		expect(output).toContain("Dockerfile");
		expect(output).not.toContain("ignored.txt");
		expect(output).not.toMatch(/^\.git$/m);
	}, 300_000);

	it.each([
		["a tag", "v1", "ref-tag"],
		["a branch", "feature", "ref-branch"],
		["a full commit sha", "HEAD-SHA", "ref-sha"],
	])(
		"builds from %s inside a sub directory",
		async (_name, ref, tag) => {
			const { lines, hooks } = collect();
			const result = await runBuild(
				makeOp({ ref: ref === "HEAD-SHA" ? headSha : ref, rootDir: "apps/web", tag }),
				hooks,
			);
			expect(await registryDigest("wcws-test/app", result.digest)).toBe(result.digest);
			expect(lines.join("\n")).toContain(`Checked out commit ${headSha.slice(0, 12)}`);
			expect(await runToCompletion(`${host}/wcws-test/app:${tag}`)).toContain(
				"marker-from-subdirectory",
			);
		},
		300_000,
	);

	it("builds a static site on nginx-unprivileged and serves it on 8080 with dotfiles blocked", async () => {
		const { hooks } = collect();
		const op = makeOp({ tag: "static-1", build: { type: "static", publishDir: "public" } });
		const result = await runBuild(op, hooks);
		expect(await registryDigest("wcws-test/app", "static-1")).toBe(result.digest);

		const info = await docker.getImage(`${host}/wcws-test/app:static-1`).inspect();
		expect(info.Config.ExposedPorts).toHaveProperty("8080/tcp");
		expect(info.Config.User).toBeTruthy();
		expect(info.Config.User).not.toBe("root");
		expect(info.Config.User).not.toBe("0");

		const container = await runContainer(`${host}/wcws-test/app:static-1`, { ports: true });
		try {
			const inspected = await container.inspect();
			const port = Number(inspected.NetworkSettings.Ports["8080/tcp"]?.[0]?.HostPort);
			const base = `http://127.0.0.1:${port}`;
			await vi.waitFor(async () => expect((await fetch(`${base}/`)).status).toBe(200), {
				timeout: 30_000,
				interval: 250,
			});
			const index = await fetch(`${base}/`);
			expect(await index.text()).toContain("wcws static");
			expect(index.headers.get("x-content-type-options")).toBe("nosniff");
			expect(index.headers.get("server")).toBe("nginx");
			expect((await fetch(`${base}/.secret`)).status).toBe(403);
			expect((await fetch(`${base}/missing.html`)).status).toBe(404);
			expect((await fetch(`${base}/../../etc/passwd`)).status).toBeGreaterThanOrEqual(400);
		} finally {
			await container.remove({ force: true });
		}
	}, 300_000);

	describe("failure paths", () => {
		it("rejects non-https URLs without touching the network", async () => {
			const { hooks } = collect();
			const error = await expectRejection(
				runBuild(makeOp({ repoUrl: "http://github.com/acme/web.git" }), {
					...hooks,
					allowFileUrls: false,
				}),
			);
			expect(error.code).toBe("BAD_REQUEST");
			const file = await expectRejection(runBuild(makeOp(), { ...hooks, allowFileUrls: false }));
			expect(file.message).toMatch(/https/);
		});

		it("rejects malformed refs, image references and mismatched registry credentials", async () => {
			const { hooks } = collect();
			expect(
				(await expectRejection(runBuild(makeOp({ ref: "--upload-pack=touch /tmp/x" }), hooks)))
					.code,
			).toBe("BAD_REQUEST");
			expect(
				(
					await expectRejection(
						runBuild(makeOp({ imageRef: `${host}/wcws-test/app@sha256:${"a".repeat(64)}` }), hooks),
					)
				).message,
			).toMatch(/tag, not a digest/);
			const mismatch = await expectRejection(
				runBuild(
					makeOp({ pushAuth: { server: "ghcr.io", username: "u", password: "p-p-p-p-p" } }),
					hooks,
				),
			);
			expect(mismatch.message).toMatch(/different registry/);
		});

		it("fails clearly for a ref that does not exist", async () => {
			const { hooks } = collect();
			const error = await expectRejection(runBuild(makeOp({ ref: "no-such-branch" }), hooks));
			expect(error.code).toBe("RUNTIME_ERROR");
			expect(error.message).toContain("git fetch failed");
		});

		it("rejects rootDir traversal and symlink escapes", async () => {
			const { hooks } = collect();
			for (const rootDir of ["../outside", "apps/../../outside", "/etc"]) {
				const error = await expectRejection(runBuild(makeOp({ rootDir }), hooks));
				expect(error).toMatchObject({ code: "BAD_REQUEST" });
			}
			const viaSymlink = await expectRejection(runBuild(makeOp({ rootDir: "escape" }), hooks));
			expect(viaSymlink).toMatchObject({ code: "BAD_REQUEST" });
			expect(viaSymlink.message).toMatch(/outside the repository/);
		});

		it("rejects bad Dockerfile and publish paths", async () => {
			const { hooks } = collect();
			const traversal = await expectRejection(
				runBuild(
					makeOp({ build: { type: "dockerfile", dockerfilePath: "../Dockerfile", args: {} } }),
					hooks,
				),
			);
			expect(traversal.code).toBe("BAD_REQUEST");
			const missing = await expectRejection(
				runBuild(
					makeOp({ build: { type: "dockerfile", dockerfilePath: "nope/Dockerfile", args: {} } }),
					hooks,
				),
			);
			expect(missing.message).toMatch(/not found/);
			const notDir = await expectRejection(
				runBuild(makeOp({ build: { type: "static", publishDir: "Dockerfile" } }), hooks),
			);
			expect(notDir.message).toMatch(/must be a directory/);
			const symlinked = await expectRejection(
				runBuild(makeOp({ build: { type: "static", publishDir: "escape" } }), hooks),
			);
			expect(symlinked.message).toMatch(/outside the repository/);
		});

		it("reports a failing build step with the daemon's explanation", async () => {
			const { lines, hooks } = collect();
			const error = await expectRejection(
				runBuild(
					makeOp({
						build: { type: "dockerfile", dockerfilePath: "fixtures/broken.Dockerfile", args: {} },
					}),
					hooks,
				),
			);
			expect(error.code).toBe("RUNTIME_ERROR");
			expect(error.message).toMatch(/image build failed: .*returned a non-zero code: 7/);
			expect(lines.join("\n")).toMatch(/RUN exit 7/);
		});

		it("fails the push to an unreachable registry after a successful build", async () => {
			const { hooks } = collect();
			const error = await expectRejection(
				runBuild(
					makeOp({ imageRef: "127.0.0.1:1/wcws-test/unreachable:1", rootDir: "apps/web" }),
					hooks,
				),
			);
			expect(error.code).toBe("RUNTIME_ERROR");
			expect(error.message).toMatch(/push failed/);
			await docker
				.getImage("127.0.0.1:1/wcws-test/unreachable:1")
				.remove({ force: true })
				.catch(() => undefined);
		}, 180_000);

		async function sleepingContainers(marker: string): Promise<number> {
			const running = await docker.listContainers();
			return running.filter((c) => c.Command.includes(marker)).length;
		}

		it("stops the build when the caller aborts and leaves no build container behind", async () => {
			const { lines } = collect();
			const ctl = new AbortController();
			const pending = runBuild(
				makeOp({
					build: {
						type: "dockerfile",
						dockerfilePath: "fixtures/slow-cancel.Dockerfile",
						args: {},
					},
				}),
				{ onLog: (l) => lines.push(l), signal: ctl.signal, allowFileUrls: true },
			);
			await vi.waitFor(() => expect(lines.join("\n")).toContain("sleep 117"), {
				timeout: 60_000,
				interval: 100,
			});
			await vi.waitFor(async () => expect(await sleepingContainers("sleep 117")).toBe(1), {
				timeout: 30_000,
				interval: 200,
			});
			const started = Date.now();
			ctl.abort();
			const error = await expectRejection(pending);
			expect(error.message).toBe("build cancelled");
			expect(Date.now() - started).toBeLessThan(10_000);
			await vi.waitFor(async () => expect(await sleepingContainers("sleep 117")).toBe(0), {
				timeout: 30_000,
				interval: 250,
			});
		}, 120_000);

		it("enforces timeoutSec", async () => {
			const { hooks } = collect();
			const error = await expectRejection(
				runBuild(
					makeOp({
						timeoutSec: 8,
						build: {
							type: "dockerfile",
							dockerfilePath: "fixtures/slow-timeout.Dockerfile",
							args: {},
						},
					}),
					hooks,
				),
			);
			expect(error.code).toBe("AGENT_TIMEOUT");
			expect(error.message).toContain("8s");
			await vi.waitFor(async () => expect(await sleepingContainers("sleep 118")).toBe(0), {
				timeout: 30_000,
				interval: 250,
			});
		}, 120_000);
	});

	describe("scanImage", () => {
		it("scans a pushed image from the local registry through host.docker.internal", async () => {
			const { hooks } = collect();
			const built = await runBuild(makeOp({ tag: "scan-1", rootDir: "apps/web" }), hooks);
			const result = await scanImage({ kind: "image.scan", image: built.imageRef });
			expect(ScanResultSchema.safeParse(result).success).toBe(true);
			expect(result.top.length).toBeLessThanOrEqual(50);
		}, 600_000);

		it("finds vulnerabilities in an old public image and respects the top-50 cap", async () => {
			const result = await scanImage({ kind: "image.scan", image: "alpine:3.10" });
			expect(ScanResultSchema.safeParse(result).success).toBe(true);
			const total = result.critical + result.high + result.medium + result.low;
			expect(total).toBeGreaterThan(0);
			expect(result.top.length).toBe(Math.min(50, total));
			for (const finding of result.top) {
				expect(["critical", "high", "medium", "low"]).toContain(finding.severity);
				expect(finding.id).toMatch(/^(CVE|GHSA|ALAS|DSA)-/);
			}
			const ranks = result.top.map((f) =>
				["critical", "high", "medium", "low"].indexOf(f.severity),
			);
			expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
		}, 600_000);

		it("serialises concurrent scans over the shared cache volume", async () => {
			const results = await Promise.all([
				scanImage({ kind: "image.scan", image: "alpine:3.10" }),
				scanImage({ kind: "image.scan", image: `${host}/wcws-test/app:scan-1` }),
			]);
			for (const r of results) expect(ScanResultSchema.safeParse(r).success).toBe(true);
		}, 600_000);

		it("fails clearly when the image cannot be pulled, and recovers for the next scan", async () => {
			const error = await expectRejection(
				scanImage({ kind: "image.scan", image: `${host}/wcws-test/does-not-exist:1` }),
			);
			expect(error.code).toBe("RUNTIME_ERROR");
			expect(error.message).toMatch(/image scan failed/);
			const ok = await scanImage({ kind: "image.scan", image: `${host}/wcws-test/app:scan-1` });
			expect(ScanResultSchema.safeParse(ok).success).toBe(true);
		}, 600_000);

		it("removes its containers and keeps the persistent cache volume", async () => {
			const trivy = await docker.listContainers({
				all: true,
				filters: { label: ["wcws.io/tool=trivy"] },
			});
			expect(trivy).toEqual([]);
			const volume = await docker.getVolume(TRIVY_CACHE_VOLUME).inspect();
			expect(volume.Name).toBe(TRIVY_CACHE_VOLUME);
		});
	});

	it("leaves no temporary build directories behind", async () => {
		expect(await listBuildTempDirs()).toEqual(await tempDirsBefore);
	});
});
