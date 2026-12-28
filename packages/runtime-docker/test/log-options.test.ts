import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { LinePrefixer } from "../src/demux";
import { streamLogs } from "../src/streams";

/** One frame of Docker's multiplexed log stream: channel byte, three zeros, a big-endian length, the text. */
function frame(channel: 1 | 2, text: string): Buffer {
	const body = Buffer.from(text);
	const header = Buffer.alloc(8);
	header[0] = channel;
	header.writeUInt32BE(body.length, 4);
	return Buffer.concat([header, body]);
}

function fakeDocker(bodies: Record<string, Buffer>, seen: Array<{ id: string; options: unknown }>) {
	return {
		getContainer: (id: string) => ({
			logs: async (options: unknown) => {
				seen.push({ id, options });
				return bodies[id] ?? Buffer.alloc(0);
			},
		}),
	} as unknown as Docker;
}

async function collect(iter: AsyncIterable<{ channel: string; text: string }>) {
	const out: Array<[string, string]> = [];
	for await (const chunk of iter) out.push([chunk.channel, chunk.text]);
	return out;
}

const signal = new AbortController().signal;

describe("LinePrefixer", () => {
	it("puts the label first by default", () => {
		const p = new LinePrefixer("replica-1");
		expect(p.apply("stdout", "a\nb\n")).toBe("[replica-1] a\n[replica-1] b\n");
	});

	it("keeps the engine's timestamp first and puts the label after it", () => {
		const p = new LinePrefixer("replica-1", true);
		expect(p.apply("stdout", "2026-11-16T17:18:13.123456789Z hello\n")).toBe(
			"2026-11-16T17:18:13.123456789Z [replica-1] hello\n",
		);
	});

	it("labels a line without a timestamp from its start, and continues a split line without a second label", () => {
		const p = new LinePrefixer("r", true);
		expect(p.apply("stdout", "no stamp\npart")).toBe("[r] no stamp\n[r] part");
		expect(p.apply("stdout", " of a line\n")).toBe(" of a line\n");
	});
});

describe("streamLogs options", () => {
	it("passes since and timestamps to the engine only when asked, and never otherwise", async () => {
		const seen: Array<{ id: string; options: unknown }> = [];
		const docker = fakeDocker({ c1: frame(1, "hi\n") }, seen);
		await collect(streamLogs(docker, [{ id: "c1" }], { tail: 50, follow: false, signal }));
		expect(seen[0]?.options).toEqual({ stdout: true, stderr: true, tail: 50, follow: false });
		await collect(
			streamLogs(docker, [{ id: "c1" }], {
				tail: 50,
				follow: false,
				signal,
				since: 1_700_000_000,
				timestamps: true,
			}),
		);
		expect(seen[1]?.options).toEqual({
			stdout: true,
			stderr: true,
			tail: 50,
			since: 1_700_000_000,
			timestamps: true,
			follow: false,
		});
	});

	it("keeps each replica's timestamp at the front of its lines when merging", async () => {
		const seen: Array<{ id: string; options: unknown }> = [];
		const docker = fakeDocker(
			{
				a: frame(1, "2026-11-16T10:00:00.000000000Z from a\n"),
				b: frame(2, "2026-11-16T10:00:01.000000000Z from b\n"),
			},
			seen,
		);
		const out = await collect(
			streamLogs(
				docker,
				[
					{ id: "a", label: "replica-0" },
					{ id: "b", label: "replica-1" },
				],
				{ tail: 10, follow: false, signal, timestamps: true },
			),
		);
		expect(out.sort()).toEqual([
			["stderr", "2026-11-16T10:00:01.000000000Z [replica-1] from b\n"],
			["stdout", "2026-11-16T10:00:00.000000000Z [replica-0] from a\n"],
		]);
	});
});
