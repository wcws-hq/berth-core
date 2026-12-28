import { describe, expect, it } from "vitest";
import {
	ACCESS_BATCH_MAX,
	AccessRecordSchema,
	AgentMessageSchema,
	cleanPath,
	parseTraefikAccessLine,
	statusClassOf,
	truncateIp,
} from "../src";

const line = (extra: Record<string, unknown> = {}): string =>
	JSON.stringify({
		ClientAddr: "203.0.113.57:51234",
		ClientHost: "203.0.113.57",
		DownstreamContentSize: 512,
		DownstreamStatus: 200,
		Duration: 12_500_000,
		RequestHost: "Shop.Example.com",
		RequestMethod: "GET",
		RequestPath: "/orders?token=secret&page=2",
		RouterName: "wcws-acme-shop-prod-abc123-web-0@file",
		ServiceName: "wcws-acme-shop-prod-abc123-web-8080@file",
		StartUTC: "2026-11-15T10:00:00.250Z",
		time: "2026-11-15T10:00:00Z",
		...extra,
	});

describe("parseTraefikAccessLine", () => {
	it("keeps only the schema fields and strips the query string from the path", () => {
		const record = parseTraefikAccessLine(line());
		expect(record).toEqual({
			ts: Date.parse("2026-11-15T10:00:00.250Z"),
			router: "wcws-acme-shop-prod-abc123-web-0",
			service: "wcws-acme-shop-prod-abc123-web-8080",
			host: "shop.example.com",
			method: "GET",
			path: "/orders",
			status: 200,
			durationMs: 12.5,
			bytes: 512,
			clientIp: "203.0.113.0",
		});
		expect(JSON.stringify(record)).not.toContain("secret");
	});

	it("never copies headers, cookies or user names even when the proxy emits them", () => {
		const record = parseTraefikAccessLine(
			line({
				request_Authorization: "Bearer abc",
				request_Cookie: "sid=1",
				RequestRefererHeader: "https://x",
				ClientUsername: "alice",
				RequestLine: "GET /orders?token=secret HTTP/1.1",
			}),
		);
		expect(record).not.toBeNull();
		const text = JSON.stringify(record);
		for (const leaked of ["Bearer", "sid=1", "alice", "secret", "referer", "Authorization"]) {
			expect(text).not.toContain(leaked);
		}
		expect(Object.keys(record ?? {}).sort()).toEqual(
			[
				"bytes",
				"clientIp",
				"durationMs",
				"host",
				"method",
				"path",
				"router",
				"service",
				"status",
				"ts",
			].sort(),
		);
	});

	it("falls back to ClientAddr and handles IPv6 clients", () => {
		expect(
			parseTraefikAccessLine(line({ ClientHost: undefined, ClientAddr: "[2001:db8:1:2::9]:4000" }))
				?.clientIp,
		).toBe("2001:db8:1::");
		expect(
			parseTraefikAccessLine(line({ ClientHost: undefined, ClientAddr: "198.51.100.77:80" }))
				?.clientIp,
		).toBe("198.51.100.0");
	});

	it("keeps unmatched requests with an empty router and drops internal routers", () => {
		expect(
			parseTraefikAccessLine(
				line({ RouterName: undefined, ServiceName: undefined, DownstreamStatus: 404 }),
			),
		).toMatchObject({
			router: "",
			service: "",
			status: 404,
		});
		expect(parseTraefikAccessLine(line({ RouterName: "api@internal" }))).toBeNull();
	});

	it("ignores lines that are not access log records", () => {
		expect(parseTraefikAccessLine("")).toBeNull();
		expect(parseTraefikAccessLine("time=2026-11-15T10:00:00Z level=info msg=hello")).toBeNull();
		expect(parseTraefikAccessLine("{not json")).toBeNull();
		expect(parseTraefikAccessLine("[1,2]")).toBeNull();
		expect(parseTraefikAccessLine('{"level":"info","msg":"x"}')).toBeNull();
		expect(parseTraefikAccessLine(line({ DownstreamStatus: 99 }))).toBeNull();
		expect(parseTraefikAccessLine(line({ RequestMethod: "G E T" }))).toBeNull();
	});

	it("caps oversized lines, paths and fields", () => {
		expect(parseTraefikAccessLine(line({ RequestPath: `/${"a".repeat(100_000)}` }))).toBeNull();
		const long = parseTraefikAccessLine(line({ RequestPath: `/${"a".repeat(3000)}` }));
		expect(long?.path.length).toBe(1024);
		expect(parseTraefikAccessLine(`{"x":"${"y".repeat(20_000)}"}`)).toBeNull();
		expect(parseTraefikAccessLine(line({ Duration: 9e18 }))?.durationMs).toBe(3_600_000);
	});
});

describe("cleanPath and truncateIp", () => {
	it("removes query, fragment and control characters", () => {
		expect(cleanPath("/a/b?x=1#frag")).toBe("/a/b");
		expect(cleanPath("/a\u0000b\n")).toBe("/ab");
		expect(cleanPath("noslash")).toBe("/noslash");
		expect(cleanPath("?only=query")).toBe("/");
	});

	it("cuts addresses to a network and refuses garbage", () => {
		expect(truncateIp("192.0.2.200")).toBe("192.0.2.0");
		expect(truncateIp("::ffff:192.0.2.9")).toBe("192.0.2.0");
		expect(truncateIp("2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff")).toBe("2001:db8:aaaa::");
		expect(truncateIp("fe80::1%eth0")).toBe("fe80:0:0::");
		expect(truncateIp("300.1.1.1")).toBe("");
		expect(truncateIp("not an ip")).toBe("");
		expect(truncateIp("")).toBe("");
	});

	it("classifies status codes", () => {
		expect(statusClassOf(204)).toBe("2xx");
		expect(statusClassOf(302)).toBe("3xx");
		expect(statusClassOf(404)).toBe("4xx");
		expect(statusClassOf(503)).toBe("5xx");
		expect(statusClassOf(101)).toBeNull();
	});
});

describe("access.log protocol event and heartbeat counters", () => {
	const record = AccessRecordSchema.parse(parseTraefikAccessLine(line()));

	it("accepts a batch and rejects an empty or oversized one", () => {
		const ok = { type: "event", event: "access.log", records: [record], dropped: 0 };
		expect(AgentMessageSchema.safeParse(ok).success).toBe(true);
		expect(AgentMessageSchema.safeParse({ ...ok, records: [] }).success).toBe(false);
		expect(
			AgentMessageSchema.safeParse({
				...ok,
				records: Array.from({ length: ACCESS_BATCH_MAX + 1 }, () => record),
			}).success,
		).toBe(false);
	});

	it("drops unknown keys such as headers from a record and refuses a path with a query", () => {
		const parsed = AgentMessageSchema.safeParse({
			type: "event",
			event: "access.log",
			records: [{ ...record, headers: { cookie: "x" } }],
			dropped: 0,
		});
		expect(parsed.success).toBe(true);
		expect(JSON.stringify(parsed.data)).not.toContain("cookie");
		expect(
			AgentMessageSchema.safeParse({
				type: "event",
				event: "access.log",
				records: [{ ...record, path: "/x?token=1" }],
				dropped: 0,
			}).success,
		).toBe(false);
	});

	const heartbeat = {
		type: "heartbeat",
		ts: 1,
		node: { cpuPercent: 1, memoryUsedMiB: 1, memoryTotalMiB: 2 },
		workloads: [],
		statuses: [],
	};

	it("keeps accepting heartbeats without network counters (older agents)", () => {
		expect(AgentMessageSchema.safeParse(heartbeat).success).toBe(true);
	});

	it("accepts network counters and rejects negative ones", () => {
		const withNet = { ...heartbeat, node: { ...heartbeat.node, netRxBytes: 10, netTxBytes: 20 } };
		const parsed = AgentMessageSchema.parse(withNet);
		expect(parsed.type === "heartbeat" && parsed.node.netRxBytes).toBe(10);
		const negative = { ...heartbeat, node: { ...heartbeat.node, netRxBytes: -1 } };
		expect(AgentMessageSchema.safeParse(negative).success).toBe(false);
	});
});
