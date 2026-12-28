import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { LABELS, scopeName } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_FALLBACK_SUBNET_POOL, HELPER_IMAGE } from "../src/constants";
import { dumpVolumeName } from "../src/container-spec";
import { Engine } from "../src/engine";
import { runImportJob } from "../src/import-job";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCK ?? "/var/run/docker.sock" });
const available = await docker.ping().then(
	() => true,
	() => false,
);

const ref: WorkloadRef = {
	workloadId: "svc_dumpvol",
	orgSlug: "wcwstest",
	projectSlug: "dumpvol",
	environmentSlug: randomBytes(3).toString("hex"),
	name: "db",
};

describe.skipIf(!available)(
	available
		? "dump volume (integration)"
		: "dump volume (integration): Docker Engine not reachable",
	{ timeout: 120_000 },
	() => {
		const engine = new Engine(docker, DEFAULT_FALLBACK_SUBNET_POOL);
		const volumeId = `it${randomBytes(4).toString("hex")}`;
		const exists = () =>
			docker
				.getVolume(dumpVolumeName(volumeId))
				.inspect()
				.then(
					() => true,
					() => false,
				);
		/** One megabyte that does not end on a tar block, so padding is exercised. */
		const content = randomBytes(1024 * 1024 + 123);

		const job = (phase: "check" | "import", command: string[], dump: { keep: boolean }) => {
			const lines: string[] = [];
			const done = runImportJob(
				engine,
				{
					jobId: `${volumeId}-${phase}`,
					phase,
					ref,
					image: HELPER_IMAGE,
					command,
					env: {},
					extraHosts: [],
					workVolume: false,
					dump: {
						volumeId,
						keep: dump.keep,
						...(phase === "check"
							? { fetch: { sizeBytes: content.length, open: async () => Readable.from([content]) } }
							: {}),
					},
					memoryMiB: 128,
					timeoutSec: 60,
				},
				{ onLog: (l) => lines.push(l), signal: new AbortController().signal },
				new AbortController().signal,
			);
			return done.then((result) => ({ result, lines }));
		};

		beforeAll(async () => {
			await engine.ensureNetwork(scopeName(ref), { [LABELS.managed]: "true" });
		});
		afterAll(async () => {
			await engine.removeVolume(dumpVolumeName(volumeId));
			await docker
				.getNetwork(scopeName(ref))
				.remove()
				.catch(() => undefined);
		});

		it("streams the file into the volume, lets the job read it as its own user, and keeps it for the next phase", async () => {
			const { result, lines } = await job("check", ["sha256sum", "/dump/dump"], { keep: true });
			expect(result.exitCode).toBe(0);
			expect(lines.join("\n")).toContain(createHash("sha256").update(content).digest("hex"));
			expect(await exists()).toBe(true);
		});

		it("the job cannot change the file, and the volume is gone when the reading phase ends", async () => {
			const { result } = await job("import", ["touch", "/dump/dump"], { keep: false });
			expect(result.exitCode).not.toBe(0);
			expect(await exists()).toBe(false);
		});
	},
);
