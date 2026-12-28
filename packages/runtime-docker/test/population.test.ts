import type { DeliveredCertificate } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { certificateFileNames, installCertificates } from "../src/certs";
import { configVolumes, populateConfigVolumes } from "../src/config-volumes";
import { refOf } from "../src/container-spec";
import type { Engine, JobSpec } from "../src/engine";
import { CERT_A, CERT_B, KEY_A, KEY_B } from "./cert-fixtures";
import { desiredWorkload } from "./fixtures";

const desired = desiredWorkload({
	spec: {
		security: { runAsUser: 1001, runAsGroup: 1002 },
		configMounts: [
			{
				mountPath: "/etc/app",
				files: [{ name: "token", content: "s3cret-token-value", secret: true }],
			},
		],
	},
});
const ref = refOf(desired);

type ConfigEngine = Parameters<typeof populateConfigVolumes>[0];

function configEngine(inUse: boolean) {
	const calls: string[] = [];
	const jobs: JobSpec[] = [];
	const engine: ConfigEngine = {
		ensureVolume: async () => {
			calls.push("ensure");
			return true;
		},
		volumeInUse: async () => inUse,
		putArchive: async () => {
			calls.push("put");
		},
		runJob: async (spec) => {
			calls.push("job");
			jobs.push(spec);
			return { exitCode: 0, output: "", timedOut: false };
		},
	};
	return { engine, calls, jobs };
}

describe("populateConfigVolumes", () => {
	it("fills and seals a volume no container mounts yet", async () => {
		const { engine, calls, jobs } = configEngine(false);
		await populateConfigVolumes(engine, desired, ref);
		expect(calls).toEqual(["ensure", "put", "job", "job"]);
		expect(jobs.map((j) => j.cmd)).toEqual([
			["chmod", "0550", "/mnt"],
			["chown", "1001:1002", "/mnt"],
		]);
		// Closed capability set: ownership and mode only.
		expect(jobs.every((j) => j.capAdd?.join() === "CHOWN,FOWNER")).toBe(true);
	});

	it("never rewrites the files of a volume a container is reading", async () => {
		const { engine, calls } = configEngine(true);
		await populateConfigVolumes(engine, desired, ref);
		expect(calls).toEqual(["ensure"]);
	});

	it("keeps the files private to the workload user and out of any error text", async () => {
		const [volume] = configVolumes(desired, ref);
		const file = volume?.entries[0];
		expect(file).toMatchObject({ type: "file", mode: 0o440, uid: 1001, gid: 1002 });
		const failing: ConfigEngine = {
			...configEngine(false).engine,
			runJob: async () => ({ exitCode: 1, output: "chown: s3cret-token-value", timedOut: false }),
		};
		const error = await populateConfigVolumes(failing, desired, ref).catch((e: Error) => e);
		expect(String(error)).not.toContain("s3cret-token-value");
	});
});

const certs: DeliveredCertificate[] = [
	{ id: "a", certificatePem: CERT_A, privateKeyPem: KEY_A },
	{ id: "b", certificatePem: CERT_B, privateKeyPem: KEY_B },
] as DeliveredCertificate[];

type CertEngine = Pick<Engine, "statVolumeFiles" | "putArchive">;

function certEngine(existing: Map<string, number>) {
	const written: Buffer[] = [];
	const asked: string[][] = [];
	const engine: CertEngine = {
		statVolumeFiles: async (_volume, paths) => {
			asked.push(paths);
			return new Map(paths.flatMap((p) => (existing.has(p) ? [[p, existing.get(p) ?? 0]] : [])));
		},
		putArchive: async (_volume, archive) => {
			if (!Buffer.isBuffer(archive)) throw new Error("certificates are written from memory");
			written.push(archive);
		},
	};
	return { engine, written, asked };
}

/** Names of the entries in a tar written by buildTar (ustar, 512 byte blocks, names at offset 0). */
function tarNames(archive: Buffer): string[] {
	const names: string[] = [];
	for (let at = 0; at + 512 <= archive.length; ) {
		const header = archive.subarray(at, at + 512);
		if (header.every((b) => b === 0)) break;
		names.push(header.toString("utf8", 0, 100).replace(/\0.*$/s, ""));
		const size = Number.parseInt(header.toString("ascii", 124, 135), 8);
		at += 512 + Math.ceil(size / 512) * 512;
	}
	return names;
}

describe("installCertificates", () => {
	it("writes the directory and every file when the volume has none", async () => {
		const { engine, written } = certEngine(new Map());
		await installCertificates(engine, ref, certs);
		expect(written).toHaveLength(1);
		const names = tarNames(written[0] ?? Buffer.alloc(0));
		expect(names).toHaveLength(5);
		expect(names[0]).toMatch(/\/$/);
	});

	it("leaves files that are already there alone, since the proxy may be reading them", async () => {
		const a = certificateFileNames(certs[0] as DeliveredCertificate);
		const probe = certEngine(new Map());
		await installCertificates(probe.engine, ref, certs);
		const prefix = (probe.asked[0] ?? [])[0]?.replace(/[^/]+$/, "") ?? "";
		const existing = new Map<string, number>([
			[`${prefix}${a.cert}`, Buffer.byteLength(CERT_A)],
			[`${prefix}${a.key}`, Buffer.byteLength(KEY_A)],
		]);
		const { engine, written } = certEngine(existing);
		await installCertificates(engine, ref, certs);
		const names = tarNames(written[0] ?? Buffer.alloc(0));
		expect(names).toHaveLength(3);
		expect(names.some((n) => n.endsWith(a.cert) || n.endsWith(a.key))).toBe(false);
	});

	it("rewrites a file that was cut short, and writes nothing when everything is present", async () => {
		const probe = certEngine(new Map());
		await installCertificates(probe.engine, ref, certs);
		const paths = probe.asked[0] ?? [];
		const sizes = [
			Buffer.byteLength(CERT_A),
			Buffer.byteLength(KEY_A),
			Buffer.byteLength(CERT_B),
			Buffer.byteLength(KEY_B),
		];
		const complete = new Map(paths.map((p, i): [string, number] => [p, sizes[i] ?? 0]));
		const none = certEngine(complete);
		await installCertificates(none.engine, ref, certs);
		expect(none.written).toEqual([]);

		const cut = new Map(complete);
		const victim = paths[1] ?? "";
		cut.set(victim, 3);
		const one = certEngine(cut);
		await installCertificates(one.engine, ref, certs);
		expect(tarNames(one.written[0] ?? Buffer.alloc(0)).filter((n) => !n.endsWith("/"))).toEqual([
			victim.replace(/^\/mnt\//, ""),
		]);
	});
});
