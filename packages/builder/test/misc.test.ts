import { once } from "node:events";
import { AppError } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { isLocalRegistry, normalizeRegistryHost, parseImageRef } from "../src/imageref";
import { defaultBuildMemoryMiB, loadLimits } from "../src/limits";
import { NIXPACKS_ARGV, nixpacksToolDockerfile } from "../src/nixpacks";
import {
	STATIC_BASE_IMAGE,
	STATIC_PORT,
	staticContextFiles,
	staticDockerfile,
	staticNginxConf,
} from "../src/static-site";
import { abortable, jsonLines, LogSink, makeScrubber, withDeadline } from "../src/util";

describe("parseImageRef", () => {
	it("parses a local registry reference", () => {
		expect(parseImageRef("localhost:5001/wcws/acme-web:rev-12")).toEqual({
			registry: "localhost:5001",
			name: "localhost:5001/wcws/acme-web",
			tag: "rev-12",
			digest: undefined,
		});
	});

	it("keeps Docker Hub names as written and defaults the registry", () => {
		expect(parseImageRef("acme/web:1")).toMatchObject({
			registry: "docker.io",
			name: "acme/web",
			tag: "1",
		});
		expect(parseImageRef("nginx")).toMatchObject({
			registry: "docker.io",
			name: "nginx",
			tag: undefined,
		});
	});

	it("parses digests and hosts with ports", () => {
		const digest = `sha256:${"a".repeat(64)}`;
		expect(parseImageRef(`registry.example.com:8443/team/app@${digest}`)).toMatchObject({
			registry: "registry.example.com:8443",
			name: "registry.example.com:8443/team/app",
			digest,
		});
	});

	it.each([
		"",
		" localhost:5001/a:b",
		"UPPER/case:1",
		"localhost:5001/a:b c",
		"localhost:5001/a:-bad",
		"a/../b:1",
		"a//b:1",
		"x@sha256:short",
		`${"a".repeat(300)}:1`,
		"$(id):1",
	])("rejects %j", (ref) => {
		expect(() => parseImageRef(ref)).toThrow(AppError);
	});

	it("normalises registry hosts for credential matching", () => {
		expect(normalizeRegistryHost("https://index.docker.io/v1/")).toBe("docker.io");
		expect(normalizeRegistryHost("Registry-1.docker.io")).toBe("docker.io");
		expect(normalizeRegistryHost("LOCALHOST:5001")).toBe("localhost:5001");
		expect(isLocalRegistry("localhost:5001")).toBe(true);
		expect(isLocalRegistry("127.0.0.1:5001")).toBe(true);
		expect(isLocalRegistry("ghcr.io")).toBe(false);
		expect(isLocalRegistry("localhost.evil.com")).toBe(false);
	});
});

describe("static site generation", () => {
	it("serves the published files from the unprivileged nginx image on 8080", () => {
		const dockerfile = staticDockerfile();
		expect(dockerfile).toContain(`FROM ${STATIC_BASE_IMAGE}`);
		expect(STATIC_BASE_IMAGE.startsWith("nginxinc/nginx-unprivileged:")).toBe(true);
		expect(dockerfile).toContain("COPY site/ /usr/share/nginx/html/");
		expect(dockerfile).toContain("EXPOSE 8080");
		expect(dockerfile).not.toMatch(/^USER root/m);
		expect(STATIC_PORT).toBe(8080);
	});

	it("uses a small hardened nginx server block", () => {
		const conf = staticNginxConf();
		expect(conf).toContain("listen 8080;");
		expect(conf).not.toMatch(/listen\s+80;/);
		expect(conf).toContain("server_tokens off;");
		expect(conf).toContain("autoindex off;");
		expect(conf).toContain("try_files $uri $uri/ =404;");
		expect(conf).toContain("nosniff");
		expect(conf).toMatch(/location ~ \/\\\.\(\?!well-known\) \{\s+deny all;/);
	});

	it("emits the Dockerfile and config as context files", () => {
		expect(staticContextFiles().map((f) => f.name)).toEqual(["Dockerfile", "nginx.conf"]);
	});
});

describe("nixpacks tool image", () => {
	it("pins the release by SHA-256 for each supported architecture", () => {
		const arm = nixpacksToolDockerfile("aarch64");
		expect(arm).toContain("aarch64-unknown-linux-musl");
		expect(arm).toContain(
			"912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39  /tmp/nixpacks.tar.gz",
		);
		expect(arm).toContain("sha256sum -c -");
		const x86 = nixpacksToolDockerfile("x86_64");
		expect(x86).toContain("x86_64-unknown-linux-musl");
		expect(x86).toContain("0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6");
		expect(nixpacksToolDockerfile("arm64")).toBe(arm);
		expect(nixpacksToolDockerfile("amd64")).toBe(x86);
	});

	it("refuses architectures without a verified release", () => {
		expect(() => nixpacksToolDockerfile("riscv64")).toThrow(/not supported on riscv64/);
	});

	it("generates the plan without BuildKit-only cache mounts", () => {
		expect(NIXPACKS_ARGV).toContain("--no-cache");
		expect(NIXPACKS_ARGV).toContain("--out");
	});
});

describe("loadLimits", () => {
	const GIB = 1024 * 1024 * 1024;

	it("has safe defaults", () => {
		const limits = loadLimits({}, 4 * GIB);
		expect(limits.buildMemoryBytes).toBe(2048 * 1024 * 1024);
		expect(limits.buildCpus).toBe(2);
		expect(limits.maxRepoBytes).toBe(1024 * 1024 * 1024);
	});

	it.each([
		["a 2 GiB server keeps the 2 GiB floor", 2, 2048],
		["a 4 GiB server keeps the 2 GiB floor", 4, 2048],
		["an 8 GiB server gets 40 percent", 8, 3276],
		["a 16 GiB server (the case where a Next.js build was killed at 2 GiB)", 16, 6144],
		["a 64 GiB server is capped at 6 GiB", 64, 6144],
	])("scales the build memory with the server: %s", (_name, hostGiB, wantMiB) => {
		expect(defaultBuildMemoryMiB(hostGiB * GIB)).toBe(wantMiB);
		expect(loadLimits({}, hostGiB * GIB).buildMemoryBytes).toBe(wantMiB * 1024 * 1024);
	});

	it("lets the operator override the scaled default", () => {
		expect(loadLimits({ WCWS_BUILD_MEMORY_MIB: "1024" }, 64 * GIB).buildMemoryBytes).toBe(
			1024 * 1024 * 1024,
		);
	});

	it("takes operator overrides and rejects nonsense", () => {
		expect(loadLimits({ WCWS_BUILD_MEMORY_MIB: "512", WCWS_BUILD_CPUS: "1" })).toMatchObject({
			buildMemoryBytes: 512 * 1024 * 1024,
			buildCpus: 1,
		});
		expect(() => loadLimits({ WCWS_BUILD_MEMORY_MIB: "abc" })).toThrow(/WCWS_BUILD_MEMORY_MIB/);
		expect(() => loadLimits({ WCWS_BUILD_CPUS: "0" })).toThrow(/WCWS_BUILD_CPUS/);
		expect(() => loadLimits({ WCWS_BUILD_MAX_REPO_MIB: "-5" })).toThrow(/WCWS_BUILD_MAX_REPO_MIB/);
	});
});

describe("makeScrubber", () => {
	it("removes known secrets and credential shapes, longest first", () => {
		const scrub = makeScrubber(["hunter2-long-pass", "hunter2", undefined]);
		expect(scrub("login hunter2-long-pass ok")).toBe("login [redacted] ok");
		expect(scrub("https://user:pw@host/x")).toContain("[redacted]@");
		expect(scrub("Authorization: Bearer abcdefghijklmnop")).toContain("Bearer [redacted]");
	});

	it("ignores secrets too short to be real", () => {
		expect(makeScrubber(["ab"])("a ab b")).toBe("a ab b");
	});
});

describe("LogSink", () => {
	function sink(max = 1_000_000, maxLine = 100) {
		const lines: string[] = [];
		return {
			lines,
			sink: new LogSink((l) => lines.push(l), makeScrubber(["s3cret-value"]), max, maxLine),
		};
	}

	it("splits chunks into lines, joins partial lines and scrubs", () => {
		const { lines, sink: s } = sink();
		s.write("Step 1/2 : FR");
		s.write("OM alpine\nStep 2/2 : echo s3cret-value\n\n");
		s.write("tail without newline");
		s.flush();
		expect(lines).toEqual([
			"Step 1/2 : FROM alpine",
			"Step 2/2 : echo [redacted]",
			"tail without newline",
		]);
	});

	it("collapses carriage-return progress to the last state", () => {
		const { lines, sink: s } = sink();
		s.write("10%\r50%\r100%\n");
		expect(lines).toEqual(["100%"]);
	});

	it("truncates long lines and stops at the byte budget with one notice", () => {
		const { lines, sink: s } = sink(60, 20);
		s.write(`${"x".repeat(50)}\n`);
		s.write("second line\n");
		s.write("third line\n");
		s.write("fourth line\n");
		expect(lines[0]).toBe(`${"x".repeat(20)} [line truncated]`);
		expect(lines.filter((l) => l.includes("truncated: size limit"))).toHaveLength(1);
		expect(lines.length).toBeLessThanOrEqual(4);
	});

	it("flushes oversized newline-free output instead of buffering forever", () => {
		const { lines, sink: s } = sink(1_000_000, 10);
		s.write("y".repeat(500));
		expect(lines.length).toBe(1);
	});
});

describe("jsonLines", () => {
	async function collect(chunks: string[]): Promise<unknown[]> {
		async function* gen() {
			for (const c of chunks) yield Buffer.from(c);
		}
		const out: unknown[] = [];
		for await (const e of jsonLines(gen())) out.push(e);
		return out;
	}

	it("parses events split across chunks and wraps non-JSON text as a stream line", async () => {
		const out = await collect([
			'{"stream":"a"}\r\n{"sta',
			'tus":"b"}\nplain text\n{"aux":{"ID":"x"}}',
		]);
		expect(out).toEqual([
			{ stream: "a" },
			{ status: "b" },
			{ stream: "plain text\n" },
			{ aux: { ID: "x" } },
		]);
	});
});

describe("deadline helpers", () => {
	it("classifies cancellation, timeout and unknown failures", async () => {
		const parent = new AbortController();
		const d = withDeadline(parent.signal, 60, "build");
		parent.abort();
		expect(d.classify(new Error("x"))).toMatchObject({
			code: "RUNTIME_ERROR",
			message: "build cancelled",
		});

		const timed = withDeadline(undefined, 0.001, "build");
		await once(timed.signal, "abort");
		expect(timed.classify(new Error("x"))).toMatchObject({ code: "AGENT_TIMEOUT" });

		const plain = withDeadline(undefined, 60, "build");
		const original = new AppError("BAD_REQUEST", "nope");
		expect(plain.classify(original)).toBe(original);
		expect(plain.classify(new Error("boom"))).toMatchObject({
			code: "RUNTIME_ERROR",
			message: "build failed",
		});
	});

	it("abortable rejects immediately on abort and passes results through", async () => {
		const ctl = new AbortController();
		const never = new Promise<number>(() => undefined);
		const pending = abortable(never, ctl.signal);
		ctl.abort(new Error("stop"));
		await expect(pending).rejects.toThrow("stop");
		await expect(abortable(Promise.resolve(7), new AbortController().signal)).resolves.toBe(7);
		await expect(abortable(Promise.resolve(1), ctl.signal)).rejects.toThrow("stop");
	});
});
