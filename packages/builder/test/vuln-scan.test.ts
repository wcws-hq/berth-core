import { chmodSync, existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { VULN_FINDINGS_MAX, VulnScanResultSchema } from "@wcws/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DockerModule from "../src/docker";
import type * as UtilModule from "../src/util";

type Script = {
	/** What the container prints to stdout. */
	stdout: Buffer[];
	stderr: string;
	exitCode: number;
	/** The container never exits, as a scanner that hangs. */
	hang?: boolean;
};

type Created = {
	options: { Cmd: string[]; Env: string[]; HostConfig: Record<string, unknown>; Image: string };
	killed: boolean;
	removed: { force?: boolean; v?: boolean } | null;
};

const fake = vi.hoisted(() => ({
	scripts: [] as Array<(cmd: string[]) => unknown>,
	created: [] as unknown[],
	imageSize: 100 * 1024 * 1024,
	imageMissing: false,
	/** The tar the scanner container was handed, as the agent packed it. */
	archive: null as Buffer | null,
	running: 0,
	maxRunning: 0,
}));

vi.mock("../src/docker", async (importOriginal) => {
	const actual = await importOriginal<typeof DockerModule>();
	const docker = {
		createVolume: async () => undefined,
		getImage: () => ({
			inspect: async () => {
				if (fake.imageMissing) throw Object.assign(new Error("no such image"), { statusCode: 404 });
				return { Size: fake.imageSize };
			},
			get: async () =>
				Readable.from(
					(async function* () {
						// Under systemd the agent's umask is 0077, so the real export is 0600 and owned by the agent.
						const tmp = realpathSync(os.tmpdir());
						for (const dir of readdirSync(tmp).filter((n) => n.startsWith("wcws-scan-"))) {
							const file = path.join(tmp, dir, "image.tar");
							if (existsSync(file)) chmodSync(file, 0o600);
						}
						yield Buffer.from("fake image archive");
					})(),
				),
		}),
		createContainer: async (options: Created["options"]) => {
			const record: Created = { options, killed: false, removed: null };
			fake.created.push(record);
			const script = (fake.scripts[0] as (cmd: string[]) => Script)(options.Cmd);
			return {
				putArchive: async (tar: Readable) => {
					const parts: Buffer[] = [];
					for await (const part of tar) parts.push(Buffer.from(part));
					fake.archive = Buffer.concat(parts);
				},
				start: async () => {
					fake.running++;
					fake.maxRunning = Math.max(fake.maxRunning, fake.running);
				},
				logs: async () => script,
				wait: async () => {
					if (script.hang) return new Promise<never>(() => undefined);
					return { StatusCode: script.exitCode };
				},
				kill: async () => {
					record.killed = true;
				},
				remove: async (opts: { force?: boolean; v?: boolean }) => {
					record.removed = opts;
					fake.running--;
				},
			};
		},
	};
	return {
		...actual,
		getDocker: () => docker,
		ensureImage: async () => undefined,
		demuxContainerOutput: async (
			_docker: unknown,
			stream: Script,
			stdout: NodeJS.WritableStream,
			stderr: NodeJS.WritableStream,
		) => {
			for (const chunk of stream.stdout) stdout.write(chunk);
			if (stream.stderr) stderr.write(stream.stderr);
		},
	};
});

// The scan's hard limit is ten minutes; a test cannot wait that long.
vi.mock("../src/util", async (importOriginal) => {
	const actual = await importOriginal<typeof UtilModule>();
	return {
		...actual,
		withDeadline: (p: AbortSignal | undefined, _s: number, w: string) =>
			actual.withDeadline(p, 0.2, w),
	};
});

import { parseVulnReport, scanLocalImage, TRIVY_IMAGE } from "../src/trivy";

const vuln = (id: string, severity: string, over: Record<string, unknown> = {}) => ({
	VulnerabilityID: id,
	PkgName: "libc6",
	InstalledVersion: "2.36-9",
	Severity: severity,
	Title: "Something is wrong",
	...over,
});
const report = (vulns: unknown[]) =>
	JSON.stringify({ Results: [{ Target: "debian", Vulnerabilities: vulns }] });
const versionOutput = JSON.stringify({
	Version: "0.58.2",
	VulnerabilityDB: { Version: 2, UpdatedAt: "2026-11-16T12:30:00.123456789Z" },
});

/** The scanner prints `body` for the scan and `version` for `trivy version`. */
function scanner(body: Partial<Script>, version: Partial<Script> = {}) {
	fake.scripts[0] = (cmd: string[]) =>
		cmd.includes("version")
			? { stdout: [Buffer.from(versionOutput)], stderr: "", exitCode: 0, ...version }
			: { stdout: [], stderr: "", exitCode: 0, ...body };
}

const scanDirs = () => readdirSync(os.tmpdir()).filter((n) => n.startsWith("wcws-scan-"));
const created = () => fake.created as Created[];

beforeEach(() => {
	fake.created.length = 0;
	fake.imageSize = 100 * 1024 * 1024;
	fake.imageMissing = false;
	fake.running = 0;
	fake.maxRunning = 0;
});

describe("parseVulnReport", () => {
	it("counts every finding per severity and counts the ones with a fix, listed or not", () => {
		const out = parseVulnReport(
			report([
				vuln("CVE-1", "CRITICAL", { FixedVersion: "2.36-10" }),
				vuln("CVE-2", "HIGH", { PkgName: "a" }),
				vuln("CVE-3", "HIGH", { PkgName: "b", FixedVersion: "1" }),
				vuln("CVE-4", "LOW", { FixedVersion: "3" }),
				vuln("CVE-5", "UNKNOWN"),
			]),
			null,
		);

		expect(out.counts).toEqual({ critical: 1, high: 2, medium: 0, low: 1 });
		expect(out.fixable).toEqual({ critical: 1, high: 1, medium: 0, low: 1 });
		expect(out.findings.map((f) => f.id)).not.toContain("CVE-5");
	});

	it("lists critical first, then by fix available, id and package", () => {
		const out = parseVulnReport(
			report([
				vuln("CVE-9", "LOW", { FixedVersion: "1" }),
				vuln("CVE-3", "HIGH"),
				vuln("CVE-2", "HIGH", { FixedVersion: "1" }),
				vuln("CVE-1", "HIGH", { FixedVersion: "1" }),
				vuln("CVE-8", "MEDIUM"),
				vuln("CVE-7", "CRITICAL"),
			]),
			null,
		);

		expect(out.findings.map((f) => f.id)).toEqual([
			"CVE-7",
			"CVE-1",
			"CVE-2",
			"CVE-3",
			"CVE-8",
			"CVE-9",
		]);
		expect(out.findings[0]).toMatchObject({ fixedVersion: null, installedVersion: "2.36-9" });
	});

	it("keeps the 200 most severe findings while the counts cover them all", () => {
		const many = [
			...Array.from({ length: 150 }, (_, i) => vuln(`CVE-L${String(i).padStart(3, "0")}`, "LOW")),
			...Array.from({ length: 120 }, (_, i) => vuln(`CVE-H${String(i).padStart(3, "0")}`, "HIGH")),
			vuln("CVE-C", "CRITICAL"),
		];

		const out = parseVulnReport(report(many), null);

		expect(out.findings).toHaveLength(VULN_FINDINGS_MAX);
		expect(out.counts).toEqual({ critical: 1, high: 120, medium: 0, low: 150 });
		expect(out.findings[0]?.id).toBe("CVE-C");
		expect(out.findings.filter((f) => f.severity === "high")).toHaveLength(120);
		expect(out.findings.filter((f) => f.severity === "low")).toHaveLength(79);
	});

	it("counts one vulnerability once per package and version, not once per target", () => {
		const twice = JSON.stringify({
			Results: [
				{ Vulnerabilities: [vuln("CVE-1", "HIGH")] },
				{
					Vulnerabilities: [
						vuln("CVE-1", "HIGH"),
						vuln("CVE-1", "HIGH", { InstalledVersion: "2.0" }),
					],
				},
			],
		});
		expect(parseVulnReport(twice, null).counts.high).toBe(2);
	});

	it("flattens and caps titles so a report cannot bloat the stored result", () => {
		const out = parseVulnReport(
			report([vuln("CVE-1", "LOW", { Title: `line one\n   line two ${"x".repeat(500)}` })]),
			null,
		);
		const title = out.findings[0]?.title ?? "";
		expect(title.startsWith("line one line two")).toBe(true);
		expect(title).toHaveLength(200);
		expect(VulnScanResultSchema.safeParse(out).success).toBe(true);
	});

	it("accepts a clean image and rejects what is not a report", () => {
		expect(parseVulnReport(JSON.stringify({ Results: null }), null).findings).toEqual([]);
		expect(() => parseVulnReport("not json", null)).toThrow(/not valid JSON/);
		expect(() => parseVulnReport(JSON.stringify({ Results: "x" }), null)).toThrow(
			/unexpected report/,
		);
	});
});

describe("scanLocalImage", () => {
	it("scans the image from the node's own engine in a locked-down container and reads the database date", async () => {
		const before = scanDirs();
		scanner({ stdout: [Buffer.from(report([vuln("CVE-1", "HIGH", { FixedVersion: "2" })]))] });

		const out = await scanLocalImage("sha256:imageid", "postgres:17.12");

		expect(out.counts.high).toBe(1);
		expect(out.fixable.high).toBe(1);
		expect(out.dbUpdatedAt).toBe("2026-11-16T12:30:00.123Z");
		const [scan, version] = created();
		expect(scan?.options.Image).toBe(TRIVY_IMAGE);
		expect(TRIVY_IMAGE).toMatch(/@sha256:[a-f0-9]{64}$/);
		expect(scan?.options.Cmd).toEqual(
			expect.arrayContaining(["--scanners", "vuln", "--input", "/input/image.tar"]),
		);
		expect(version?.options.Cmd).toContain("version");
		for (const c of [scan, version]) {
			const host = c?.options.HostConfig as {
				Mounts: Array<{ Source: string }>;
				Binds?: string[];
				Memory: number;
				CapDrop: string[];
				ReadonlyRootfs: boolean;
				Privileged: boolean;
			};
			expect(host.Mounts.map((m) => m.Source)).toEqual(["wcws-trivy-cache"]);
			expect(host.Memory).toBeGreaterThan(0);
			expect(host.CapDrop).toEqual(["ALL"]);
			expect(host.ReadonlyRootfs).toBe(true);
			expect(host.Privileged).toBe(false);
			expect(JSON.stringify(c?.options)).not.toContain("docker.sock");
			expect(c?.options.Env.some((e) => /USERNAME|PASSWORD/.test(e))).toBe(false);
			expect(c?.removed).toEqual({ force: true, v: true });
		}
		expect(scanDirs().filter((d) => !before.includes(d))).toEqual([]);
	});

	it("hands the scanner an archive it can read even when the export is private to the agent", async () => {
		fake.archive = null;
		scanner({ stdout: [Buffer.from(report([]))] });

		await scanLocalImage("sha256:imageid", "postgres:17.12");

		const sent = (): Buffer | null => fake.archive;
		const header = sent()?.subarray(0, 512);
		if (!header) throw new Error("the scanner container was never handed an archive");
		const octal = (from: number) =>
			Number.parseInt(header.subarray(from, from + 7).toString("ascii"), 8);
		expect(header.subarray(0, 9).toString("ascii")).toBe("image.tar");
		// The scanner drops every capability, so it opens the file as a plain user: owner root, readable by all.
		expect(octal(108)).toBe(0);
		expect(octal(116)).toBe(0);
		expect(octal(100) & 0o444).toBe(0o444);
	});

	it("still answers when the database date cannot be read", async () => {
		scanner({ stdout: [Buffer.from(report([]))] }, { exitCode: 1, stdout: [] });

		const out = await scanLocalImage("sha256:imageid", "postgres:17.12");

		expect(out).toMatchObject({
			dbUpdatedAt: null,
			counts: { critical: 0, high: 0, medium: 0, low: 0 },
		});
	});

	it("fails instead of cutting the report when it is larger than Berth reads, and stops the scanner", async () => {
		scanner({ stdout: [Buffer.alloc(33 * 1024 * 1024, 0x20)] });

		await expect(scanLocalImage("sha256:imageid", "postgres:17.12")).rejects.toThrow(
			/larger than 32 MiB/,
		);

		const [scan] = created();
		expect(scan?.killed).toBe(true);
		expect(scan?.removed).toEqual({ force: true, v: true });
	});

	it("reports the scanner's exit code and last words, and removes the container", async () => {
		scanner({ exitCode: 2, stderr: "FATAL failed to download vulnerability DB\n" });

		await expect(scanLocalImage("sha256:imageid", "postgres:17.12")).rejects.toThrow(
			/exit code 2.*failed to download vulnerability DB/,
		);
		expect(created()[0]?.removed).toEqual({ force: true, v: true });
	});

	it("gives up at the time limit, removes the container and leaves no exported archive behind", async () => {
		const before = scanDirs();
		scanner({ hang: true });

		const err = await scanLocalImage("sha256:imageid", "postgres:17.12").catch((e: unknown) => e);

		expect(err).toMatchObject({ code: "AGENT_TIMEOUT" });
		expect(created()[0]?.removed).toEqual({ force: true, v: true });
		expect(scanDirs().filter((d) => !before.includes(d))).toEqual([]);
	});

	it("refuses an image too large to export before writing anything or starting a scanner", async () => {
		fake.imageSize = 4 * 1024 ** 3;
		scanner({ stdout: [Buffer.from(report([]))] });

		await expect(scanLocalImage("sha256:imageid", "big:1")).rejects.toThrow(/4.0 GiB.*3 GiB/);

		expect(created()).toHaveLength(0);
	});

	it("says so when the image is no longer on the node", async () => {
		fake.imageMissing = true;
		scanner({});

		await expect(scanLocalImage("sha256:gone", "app:1")).rejects.toThrow(/no longer on this node/);
		expect(created()).toHaveLength(0);
	});

	it("never runs two scanners at once, because they share one database cache", async () => {
		scanner({ stdout: [Buffer.from(report([]))] });

		await Promise.all([
			scanLocalImage("sha256:a", "a:1"),
			scanLocalImage("sha256:b", "b:1"),
			scanLocalImage("sha256:c", "c:1"),
		]);

		expect(created()).toHaveLength(6);
		expect(fake.maxRunning).toBe(1);
	});
});
