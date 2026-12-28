import { describe, expect, it } from "vitest";
import { type StreamEmitter, StreamTable } from "../src/streams";
import { FakeExecSession, Feed } from "./helpers/fake-runtime";
import { waitUntil } from "./helpers/fixtures";

type Data = { streamId: string; seq: number; channel: string; data: string };

function table(
	limits: Partial<{ maxStreams: number; idleTimeoutMs: number; maxBytes: number }> = {},
) {
	const data: Data[] = [];
	const ended: Array<[string, string]> = [];
	const emitter: StreamEmitter = {
		data: async (streamId, seq, channel, text) => {
			data.push({ streamId, seq, channel, data: text });
		},
		end: (streamId, reason) => {
			ended.push([streamId, reason]);
		},
	};
	const streams = new StreamTable(
		{ maxStreams: 4, idleTimeoutMs: 60_000, maxBytes: 1e9, ...limits },
		{ now: () => 42 },
		emitter,
	);
	return { streams, data, ended };
}

describe("StreamTable", () => {
	it("counts sequence numbers and bytes per stream, in both directions", async () => {
		const { streams, data, ended } = table();
		const session = new FakeExecSession();
		const stream = streams.register("x1", "exec", new AbortController());
		stream.session = session;
		const pumping = streams.pump(stream, session.output);

		session.feed.push({ channel: "stdout", text: "héllo" }); // 6 bytes
		session.feed.push({ channel: "stderr", text: "err" }); // 3 bytes
		await waitUntil(() => data.length === 2, "two chunks");
		streams.input("x1", "ls\n");
		streams.input("x1", "pwd\n");

		expect(streams.stats()).toEqual([
			{ streamId: "x1", kind: "exec", bytesOut: 9, bytesIn: 7, seq: 2, lastActivity: 42 },
		]);
		expect(data.map((d) => d.seq)).toEqual([0, 1]);

		streams.close("x1", "closed");
		await pumping;
		expect(ended).toEqual([["x1", "closed"]]);
		expect(streams.size).toBe(0);
	});

	it("splits very large chunks so no frame exceeds the protocol limit", async () => {
		const { streams, data } = table();
		const feed = new Feed<{ channel: "stdout" | "stderr"; text: string }>();
		const stream = streams.register("l1", "logs", new AbortController());
		const pumping = streams.pump(stream, feed);
		feed.push({ channel: "stdout", text: "a".repeat(1_200_000) });
		feed.end();
		await pumping;
		expect(data.map((d) => d.data.length)).toEqual([524_288, 524_288, 151_424]);
		expect(data.map((d) => d.seq)).toEqual([0, 1, 2]);
	});

	it("closing is idempotent and only emits one end event", () => {
		const { streams, ended } = table();
		streams.register("a", "logs", new AbortController());
		expect(streams.close("a", "first")).toBe(true);
		expect(streams.close("a", "second")).toBe(false);
		expect(ended).toEqual([["a", "first"]]);
	});

	it("discard frees the slot without reporting an end", () => {
		const { streams, ended } = table({ maxStreams: 1 });
		const abort = new AbortController();
		streams.register("a", "logs", abort);
		streams.discard("a");
		expect(abort.signal.aborted).toBe(true);
		expect(streams.size).toBe(0);
		expect(ended).toEqual([]);
		streams.register("b", "logs", new AbortController());
	});

	it("an emitter that rejects ends the stream with an error", async () => {
		const ended: Array<[string, string]> = [];
		const streams = new StreamTable(
			{ maxStreams: 2, idleTimeoutMs: 60_000, maxBytes: 1e9 },
			{ now: () => 0 },
			{
				data: async () => {
					throw new Error("socket closed");
				},
				end: (id, reason) => {
					ended.push([id, reason]);
				},
			},
		);
		const feed = new Feed<{ channel: "stdout" | "stderr"; text: string }>();
		const stream = streams.register("l1", "logs", new AbortController());
		const pumping = streams.pump(stream, feed);
		feed.push({ channel: "stdout", text: "x" });
		await pumping;
		expect(ended).toEqual([["l1", "error"]]);
		expect(streams.size).toBe(0);
	});

	it("closeAll ends every stream", () => {
		const { streams, ended } = table();
		for (const id of ["a", "b", "c"]) streams.register(id, "logs", new AbortController());
		streams.closeAll("connection lost");
		expect(ended.map(([, reason]) => reason)).toEqual([
			"connection lost",
			"connection lost",
			"connection lost",
		]);
		expect(streams.size).toBe(0);
	});
});
