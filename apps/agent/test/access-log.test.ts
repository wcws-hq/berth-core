import { AccessRecordSchema, type AgentHeartbeat } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { AccessLogCollector } from "../src/access-log";
import { buildHeartbeat, NodeSampler, parseProcNetDev } from "../src/heartbeat";
import type { WorkloadRegistry } from "../src/registry";
import { FakeRuntime } from "./helpers/fake-runtime";
import { FakeTransport } from "./helpers/harness";

const traefikLine = (n: number, extra: Record<string, unknown> = {}): string =>
	JSON.stringify({
		ClientHost: "198.51.100.23",
		DownstreamContentSize: 10 + n,
		DownstreamStatus: n % 2 === 0 ? 200 : 502,
		Duration: 3_000_000,
		RequestHost: "app.example.com",
		RequestMethod: "GET",
		RequestPath: `/item/${n}?session=abc`,
		RouterName: "router-0@file",
		ServiceName: "svc-80@file",
		StartUTC: "2026-11-15T10:00:00Z",
		...extra,
	});

function collector(opts: ConstructorParameters<typeof AccessLogCollector>[1] = {}) {
	const runtime = new FakeRuntime();
	const transport = new FakeTransport();
	const abort = new AbortController();
	const c = new AccessLogCollector({ runtime, transport, signal: abort.signal }, opts);
	return { c, runtime, transport, abort };
}

describe("AccessLogCollector", () => {
	it("sends parsed records without query strings, headers or full addresses", () => {
		const { c, transport } = collector();
		c.accept(traefikLine(1, { request_Authorization: "Bearer x", ClientUsername: "bob" }));
		c.accept("time=2026 level=info msg=not-an-access-record");
		c.flush();
		const [event] = transport.events("access.log");
		expect(event?.records).toHaveLength(1);
		const record = AccessRecordSchema.parse(event?.records[0]);
		expect(record.path).toBe("/item/1");
		expect(record.clientIp).toBe("198.51.100.0");
		const wire = JSON.stringify(event);
		for (const leaked of ["session=abc", "Bearer", "bob", "198.51.100.23"]) {
			expect(wire).not.toContain(leaked);
		}
	});

	it("splits a large flush into batches within the protocol cap", () => {
		const { c, transport } = collector({ burst: 2000, maxBuffered: 2000 });
		// Admitting 1200 lines flushes automatically at 500 each time.
		for (let i = 0; i < 1200; i++) c.accept(traefikLine(i));
		c.flush();
		const sizes = transport.events("access.log").map((e) => e.records.length);
		expect(sizes).toEqual([500, 500, 200]);
	});

	it("drops records over the rate limit and reports how many in the next batch", () => {
		let now = 0;
		const { c, transport } = collector({ ratePerSecond: 10, burst: 5, now: () => now });
		for (let i = 0; i < 8; i++) c.accept(traefikLine(i));
		c.flush();
		expect(transport.events("access.log").map((e) => [e.records.length, e.dropped])).toEqual([
			[5, 3],
		]);
		// A second later the bucket holds ten tokens again (capped at the burst of five).
		now = 1000;
		for (let i = 0; i < 6; i++) c.accept(traefikLine(i));
		c.flush();
		expect(transport.events("access.log").map((e) => [e.records.length, e.dropped])).toEqual([
			[5, 3],
			[5, 1],
		]);
	});

	it("bounds the buffer and never grows it while nothing is flushed", () => {
		const { c, transport } = collector({ burst: 10_000, maxBuffered: 50 });
		for (let i = 0; i < 400; i++) c.accept(traefikLine(i));
		c.flush();
		expect(transport.events("access.log").flatMap((e) => e.records)).toHaveLength(50);
		expect(transport.events("access.log").reduce((n, e) => n + e.dropped, 0)).toBe(350);
	});

	it("drops a frame while the link is down instead of queueing it", () => {
		const { c, transport } = collector();
		transport.goOffline();
		c.accept(traefikLine(1));
		c.flush();
		expect(transport.events("access.log")).toHaveLength(0);
	});

	it("follows the runtime stream, flushes on the timer and stops with the signal", async () => {
		const { c, runtime, transport, abort } = collector({ flushMs: 5 });
		const running = c.start();
		runtime.accessLogFeed.push(traefikLine(2));
		runtime.accessLogFeed.push(traefikLine(3));
		await expect.poll(() => transport.events("access.log").length).toBeGreaterThan(0);
		abort.abort();
		await running;
		expect(transport.events("access.log").flatMap((e) => e.records)).toHaveLength(2);
	});
});

describe("node network counters", () => {
	const dev = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9000000 100 0 0 0 0 0 0 9000000 100 0 0 0 0 0 0
  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0
  ens5: 500 5 0 0 0 0 0 0 700 7 0 0 0 0 0 0
docker0: 70000 1 0 0 0 0 0 0 80000 1 0 0 0 0 0 0
veth1a2b: 60000 1 0 0 0 0 0 0 65000 1 0 0 0 0 0 0
br-1234abcd: 50000 1 0 0 0 0 0 0 51000 1 0 0 0 0 0 0
`;

	it("adds up the physical interfaces and skips loopback and container networking", () => {
		expect(parseProcNetDev(dev)).toEqual({ rxBytes: 1500, txBytes: 2700 });
	});

	it("ignores malformed rows", () => {
		expect(parseProcNetDev("garbage\n eth0: x y\n")).toEqual({ rxBytes: 0, txBytes: 0 });
		expect(parseProcNetDev("")).toEqual({ rxBytes: 0, txBytes: 0 });
	});

	it("reports the sum of the workload counters when the host has none (Kubernetes, non-Linux)", async () => {
		const runtime = new FakeRuntime();
		runtime.metricsImpl = async () => [
			{ workloadId: "svc_a", cpuPercent: 1, memoryMiB: 10, netRxBytes: 100, netTxBytes: 10 },
			{ workloadId: "svc_b", cpuPercent: 1, memoryMiB: 10, netRxBytes: 50, netTxBytes: 5 },
		];
		const registry = { list: () => [] } as unknown as WorkloadRegistry;
		const hb: AgentHeartbeat = await buildHeartbeat({
			runtime,
			registry,
			sampler: new NodeSampler("/tmp", false),
			clock: { now: () => 1 },
		});
		expect(hb.node.netRxBytes).toBe(150);
		expect(hb.node.netTxBytes).toBe(15);
	});
});
