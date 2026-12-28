import { Readable } from "node:stream";
import type { ImportJobSpec } from "@wcws/runtime";
import type { DumpRef } from "@wcws/shared";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedSourceHosts } from "../src/import-job";
import type { ProbeNetwork } from "../src/probe";
import { type OpInput, ref } from "./helpers/fixtures";
import { Harness } from "./helpers/harness";

const IMAGE = `postgres:17.12@sha256:${"a".repeat(64)}`;

function network(dns: Record<string, string[]>): ProbeNetwork {
	const refuse = () => Promise.reject(new Error("not used"));
	return {
		resolve: async (host) => {
			const found = dns[host];
			if (!found) throw new Error("ENOTFOUND");
			return found;
		},
		request: refuse,
		tcp: refuse,
		tls: refuse,
	};
}

const importOp = (over: Record<string, unknown> = {}): OpInput =>
	({
		kind: "job.import",
		jobId: "dbi_x-import",
		phase: "import",
		ref: ref("db"),
		image: IMAGE,
		command: ["bash", "-c", "true"],
		env: { SRC_PASSWORD: "hunter2-hunter2" },
		workVolume: false,
		memoryMiB: 512,
		timeoutSec: 60,
		...over,
	}) as OpInput;

describe("pinnedSourceHosts", () => {
	const net = network({
		"old.example.com": ["93.184.216.34"],
		"lan.example.com": ["10.0.0.7"],
		"mixed.example.com": ["93.184.216.34", "10.0.0.7"],
		"meta.example.com": ["169.254.169.254"],
	});

	it("pins a public name to the address it checked", async () => {
		expect(
			await pinnedSourceHosts(net, { host: "Old.Example.com".toLowerCase(), allowPrivate: false }),
		).toEqual(["old.example.com:93.184.216.34"]);
	});
	it("needs no entry for an IP literal, and none without a source", async () => {
		expect(await pinnedSourceHosts(net, { host: "93.184.216.34", allowPrivate: false })).toEqual(
			[],
		);
		expect(await pinnedSourceHosts(net, undefined)).toEqual([]);
	});
	it("refuses private addresses unless allowed and metadata addresses always", async () => {
		await expect(
			pinnedSourceHosts(net, { host: "lan.example.com", allowPrivate: false }),
		).rejects.toThrow(/not allowed/);
		await expect(
			pinnedSourceHosts(net, { host: "lan.example.com", allowPrivate: true }),
		).resolves.toEqual(["lan.example.com:10.0.0.7"]);
		await expect(
			pinnedSourceHosts(net, { host: "mixed.example.com", allowPrivate: false }),
		).rejects.toThrow(/not allowed/);
		for (const allowPrivate of [false, true]) {
			await expect(
				pinnedSourceHosts(net, { host: "meta.example.com", allowPrivate }),
			).rejects.toThrow(/not allowed/);
			await expect(
				pinnedSourceHosts(net, { host: "169.254.169.254", allowPrivate }),
			).rejects.toThrow(/not allowed/);
		}
	});
});

describe("job.import and job.cancel through the dispatcher", () => {
	let h: Harness;
	afterEach(async () => {
		await h.dispose();
	});

	it("runs the phase with the pinned host and streams scrubbed log lines as job.log events", async () => {
		h = await Harness.create({ probeNetwork: network({ "old.example.com": ["93.184.216.34"] }) });
		h.runtime.importJobImpl = async (_spec, hooks) => {
			hooks.onLog("copying with Authorization Bearer abcdefghijklmnop1234");
			return {
				exitCode: 0,
				timedOut: false,
				canceled: false,
				durationMs: 3,
				results: ["info\tpostgres\t16\t1\t1"],
				volume: null,
			};
		};
		const result = await h.run(
			importOp({ source: { host: "old.example.com", allowPrivate: false } }),
		);
		expect(result).toMatchObject({
			ok: true,
			data: { exitCode: 0, results: ["info\tpostgres\t16\t1\t1"] },
		});
		const spec = h.runtime.callsTo("importJob")[0]?.args[0];
		expect(spec).toMatchObject({
			jobId: "dbi_x-import",
			phase: "import",
			extraHosts: ["old.example.com:93.184.216.34"],
			env: { SRC_PASSWORD: "hunter2-hunter2" },
		});
		const lines = h.transport.events("job.log");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({ jobId: "dbi_x-import" });
		expect(JSON.stringify(lines)).not.toContain("abcdefghijklmnop1234");
	});

	it("refuses a source on a metadata address before any container exists", async () => {
		h = await Harness.create({
			probeNetwork: network({ "evil.example.com": ["169.254.169.254"] }),
		});
		const result = await h.run(
			importOp({ source: { host: "evil.example.com", allowPrivate: true } }),
		);
		expect(result.ok).toBe(false);
		expect(h.runtime.callsTo("importJob")).toHaveLength(0);
	});

	it("gives the runtime a dump whose download is the one the command granted", async () => {
		const grant: DumpRef = { grantId: "g".repeat(43), sha256: "a".repeat(64), sizeBytes: 5 };
		const opened: DumpRef[] = [];
		h = await Harness.create({
			dumps: async (dump) => {
				opened.push(dump);
				return Readable.from([Buffer.from("hello")]);
			},
		});
		// The runtime decides when to fetch; here it reads the stream it was given.
		h.runtime.importJobImpl = async (spec) => {
			const stream = await spec.dump?.fetch?.open(new AbortController().signal);
			const chunks: Buffer[] = [];
			for await (const chunk of stream ?? []) chunks.push(chunk as Buffer);
			return {
				exitCode: 0,
				timedOut: false,
				canceled: false,
				durationMs: 1,
				results: [Buffer.concat(chunks).toString()],
				volume: null,
			};
		};
		const result = await h.run(
			importOp({ phase: "check", dump: { volumeId: "dbi_x", fetch: grant, keep: true } }),
		);
		expect(result).toMatchObject({ ok: true, data: { results: ["hello"] } });
		expect(opened).toEqual([grant]);
		const specs = () => h.runtime.callsTo("importJob").map((c) => c.args[0] as ImportJobSpec);
		expect(specs()[0]?.dump).toMatchObject({
			volumeId: "dbi_x",
			keep: true,
			fetch: { sizeBytes: 5 },
		});

		// A later phase only names the volume: nothing is fetched again.
		await h.run(importOp({ dump: { volumeId: "dbi_x", keep: false } }));
		expect(specs()[1]?.dump).toEqual({ volumeId: "dbi_x", keep: false });
		expect(opened).toHaveLength(1);
	});

	it("refuses to fetch a dump when it has no way to download one", async () => {
		h = await Harness.create();
		const result = await h.run(
			importOp({
				phase: "check",
				dump: {
					volumeId: "dbi_x",
					fetch: { grantId: "g".repeat(43), sha256: "a".repeat(64), sizeBytes: 5 },
					keep: true,
				},
			}),
		);
		expect(result.ok).toBe(false);
		expect(h.runtime.callsTo("importJob")).toHaveLength(0);
	});

	it("passes cancel to the runtime and reports whether a job was running", async () => {
		h = await Harness.create();
		h.runtime.cancelJobImpl = async (jobId) => jobId === "dbi_x-import";
		expect(await h.run({ kind: "job.cancel", jobId: "dbi_x-import" })).toMatchObject({
			ok: true,
			data: { canceled: true },
		});
		expect(await h.run({ kind: "job.cancel", jobId: "other" })).toMatchObject({
			ok: true,
			data: { canceled: false },
		});
		expect(h.runtime.callsTo("cancelJob").map((c) => c.args[0])).toEqual(["dbi_x-import", "other"]);
	});

	it("needs the deploy capability", async () => {
		h = await Harness.create({ capabilities: [] });
		const result = await h.run(importOp());
		expect(result).toMatchObject({ ok: false });
		expect(h.runtime.calls).toHaveLength(0);
	});
});
