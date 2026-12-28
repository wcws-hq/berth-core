import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import type { SleepSupport, SleepTarget } from "@wcws/runtime";
import type { WorkloadStatus } from "@wcws/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
	hostOf,
	matchSleeper,
	stripHopByHop,
	WAKER_HOP_HEADER,
	WAKER_LOOP_HEADER,
	Waker,
	type WakerLimits,
	wakingPage,
} from "../src/waker";

const ref = {
	workloadId: "svc_1",
	orgSlug: "o",
	projectSlug: "p",
	environmentSlug: "e",
	name: "web",
};
const target = (over: Partial<SleepTarget> = {}): SleepTarget => ({
	ref,
	hosts: [{ host: "app.example.com", path: "/", https: false, wildcard: false }],
	wakeTimeoutSec: 2,
	...over,
});
const running = (): WorkloadStatus => ({
	workloadId: "svc_1",
	phase: "running",
	readyReplicas: 1,
	desiredReplicas: 1,
	updatedAt: new Date(0).toISOString(),
});

type Seen = { method?: string; url?: string; headers: IncomingHttpHeaders; body: string };

describe("matchSleeper", () => {
	const wildcard = target({
		ref: { ...ref, workloadId: "svc_2" },
		hosts: [{ host: "*.example.com", path: "/", https: true, wildcard: true }],
	});
	it("prefers an exact host over a wildcard and refuses unknown hosts", () => {
		const all = [wildcard, target()];
		expect(matchSleeper(all, "app.example.com", "/")?.target.ref.workloadId).toBe("svc_1");
		expect(matchSleeper(all, "other.example.com", "/")?.target.ref.workloadId).toBe("svc_2");
		expect(matchSleeper(all, "a.b.example.com", "/")).toBeNull();
		expect(matchSleeper(all, "evil.test", "/")).toBeNull();
	});
	it("matches the longest path prefix on a segment boundary", () => {
		const api = target({
			ref: { ...ref, workloadId: "svc_3" },
			hosts: [{ host: "app.example.com", path: "/api", https: false, wildcard: false }],
		});
		const all = [target(), api];
		expect(matchSleeper(all, "app.example.com", "/api/x")?.target.ref.workloadId).toBe("svc_3");
		expect(matchSleeper(all, "app.example.com", "/apix")?.target.ref.workloadId).toBe("svc_1");
	});
});

describe("helpers", () => {
	it("hostOf accepts DNS names only", () => {
		expect(hostOf("App.Example.com:8080")).toBe("app.example.com");
		expect(hostOf("127.0.0.1")).toBeNull();
		expect(hostOf("a b")).toBeNull();
		expect(hostOf(undefined)).toBeNull();
	});
	it("stripHopByHop removes standard and Connection-named headers", () => {
		const out = stripHopByHop({
			connection: "x-private, keep-alive",
			"x-private": "1",
			"keep-alive": "5",
			te: "trailers",
			"transfer-encoding": "chunked",
			accept: "*/*",
		});
		expect(out).toEqual({ accept: "*/*" });
	});
	it("the waking page escapes the host and refreshes", () => {
		const page = wakingPage("<b>x</b>.example.com", false);
		expect(page).not.toContain("<b>x");
		expect(page).toContain('http-equiv="refresh"');
	});
});

describe("Waker", () => {
	const closers: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const close of closers.splice(0)) await close();
	});

	async function setup(opts: {
		targets?: SleepTarget[];
		wake?: () => Promise<WorkloadStatus>;
		limits?: Partial<WakerLimits>;
		now?: () => number;
		/** How many first requests the fake proxy bounces back as the waker's own loop answer. */
		staleReplies?: number;
	}) {
		const seen: Seen[] = [];
		let staleLeft = opts.staleReplies ?? 0;
		const upstream: Server = createServer((req, res) => {
			if (staleLeft > 0) {
				staleLeft--;
				req.resume();
				res.writeHead(508, { [WAKER_LOOP_HEADER]: "1", connection: "close" });
				res.end("Loop detected");
				return;
			}
			let body = "";
			req.on("data", (c) => {
				body += c;
			});
			req.on("end", () => {
				seen.push({ method: req.method, url: req.url, headers: req.headers, body });
				res.writeHead(201, { "x-up": "1", connection: "close" });
				res.end("from upstream");
			});
		});
		await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
		const upPort = (upstream.address() as { port: number }).port;
		let wakes = 0;
		const sleep: SleepSupport = {
			wakerAddress: async () => ({ bindHost: "127.0.0.1", proxyUrl: "http://127.0.0.1:1" }),
			attach: () => undefined,
			sleepers: async () => opts.targets ?? [target()],
			wake: async () => {
				wakes++;
				return (opts.wake ?? (async () => running()))();
			},
			edge: async () => ({ host: "127.0.0.1", httpPort: upPort, httpsPort: upPort }),
		};
		const woke: WorkloadStatus[] = [];
		const waker = new Waker({
			sleep,
			clock: { now: opts.now ?? (() => Date.now()) },
			onWoke: (s) => woke.push(s),
			limits: opts.limits,
		});
		const port = await waker.listen("127.0.0.1", 0);
		closers.push(async () => {
			await waker.close();
			await new Promise<void>((r) => upstream.close(() => r()));
		});
		return { port, seen, woke, wakes: () => wakes };
	}

	const call = (
		port: number,
		over: {
			host?: string;
			path?: string;
			method?: string;
			headers?: Record<string, string>;
			body?: string;
		} = {},
	) =>
		new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
			(resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path: over.path ?? "/hello?x=1",
						method: over.method ?? "GET",
						headers: { host: over.host ?? "app.example.com", ...over.headers },
					},
					(res) => {
						let body = "";
						res.on("data", (c) => {
							body += c;
						});
						res.on("end", () =>
							resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
						);
					},
				);
				req.on("error", reject);
				req.end(over.body);
			},
		);

	it("wakes the workload, then forwards the request with cleaned and added headers", async () => {
		const { port, seen, woke, wakes } = await setup({});
		const res = await call(port, {
			method: "POST",
			body: "payload",
			headers: {
				connection: "x-secret",
				"x-secret": "1",
				"x-forwarded-for": "198.51.100.9",
				"content-length": "7",
			},
		});
		expect(res.status).toBe(201);
		expect(res.body).toBe("from upstream");
		expect(res.headers["x-up"]).toBe("1");
		expect(wakes()).toBe(1);
		expect(woke).toHaveLength(1);
		const got = seen[0];
		expect(got?.method).toBe("POST");
		expect(got?.url).toBe("/hello?x=1");
		expect(got?.body).toBe("payload");
		expect(got?.headers["x-secret"]).toBeUndefined();
		expect(got?.headers.host).toBe("app.example.com");
		expect(got?.headers["x-forwarded-host"]).toBe("app.example.com");
		expect(got?.headers["x-forwarded-for"]).toContain("198.51.100.9, ");
		expect(got?.headers[WAKER_HOP_HEADER]).toBe("1");
	});

	it("replays the Authorization header, so a woken service behind basic auth answers instead of 401", async () => {
		const { port, seen } = await setup({});
		const res = await call(port, { headers: { authorization: "Basic YWxpY2U6cGFzcw==" } });
		expect(res.status).toBe(201);
		expect(seen[0]?.headers.authorization).toBe("Basic YWxpY2U6cGFzcw==");
	});

	it("sends the request again while the proxy still routes the host back to the waker", async () => {
		const { port, seen } = await setup({ staleReplies: 3, limits: { staleRouteDelayMs: 5 } });
		const res = await call(port, {
			method: "POST",
			body: "payload",
			headers: { "content-length": "7" },
		});
		expect(res.status).toBe(201);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.body).toBe("payload");
	});

	it("gives up with the loop answer when the proxy never switches the route", async () => {
		const { port, seen } = await setup({
			staleReplies: 100,
			limits: { staleRouteRetries: 2, staleRouteDelayMs: 5 },
		});
		const res = await call(port, {});
		expect(res.status).toBe(508);
		expect(seen).toHaveLength(0);
	});

	it("answers with the waking page when the wake takes longer than the timeout", async () => {
		const { port, seen } = await setup({
			targets: [target({ wakeTimeoutSec: 1 })],
			wake: () => new Promise((r) => setTimeout(() => r(running()), 3000)),
		});
		const res = await call(port);
		expect(res.status).toBe(503);
		expect(res.headers["content-type"]).toContain("text/html");
		expect(res.headers["retry-after"]).toBe("3");
		expect(res.body).toContain('http-equiv="refresh"');
		expect(seen).toHaveLength(0);
	}, 10_000);

	it("shows the failure page when the wake fails", async () => {
		const { port } = await setup({ wake: async () => Promise.reject(new Error("boom")) });
		const res = await call(port);
		expect(res.status).toBe(503);
		expect(res.body).toContain("could not wake");
	});

	it("shares one wake between concurrent first requests", async () => {
		const { port, wakes } = await setup({
			wake: () => new Promise((r) => setTimeout(() => r(running()), 150)),
		});
		const results = await Promise.all([call(port), call(port), call(port)]);
		expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
		expect(wakes()).toBe(1);
	});

	it("never wakes or forwards for an unknown host", async () => {
		const { port, seen, wakes } = await setup({});
		const res = await call(port, { host: "evil.example.net" });
		expect(res.status).toBe(404);
		expect(wakes()).toBe(0);
		expect(seen).toHaveLength(0);
	});

	it("is not an open proxy: absolute URLs, CONNECT-style paths and bad hosts are refused", async () => {
		const { port, seen, wakes } = await setup({});
		expect((await call(port, { path: "http://evil.test/" })).status).toBe(400);
		expect((await call(port, { path: "//evil.test/x" })).status).toBe(400);
		expect((await call(port, { host: "127.0.0.1" })).status).toBe(400);
		expect(wakes()).toBe(0);
		expect(seen).toHaveLength(0);
	});

	it("refuses a request that already went through the waker (loop)", async () => {
		const { port, seen, wakes } = await setup({});
		const res = await call(port, { headers: { [WAKER_HOP_HEADER]: "1" } });
		expect(res.status).toBe(508);
		expect(wakes()).toBe(0);
		expect(seen).toHaveLength(0);
	});

	it("rate limits per host and answers 429", async () => {
		let t = 0;
		const { port } = await setup({ limits: { burst: 2, refillPerSec: 1 }, now: () => t });
		expect((await call(port)).status).toBe(201);
		expect((await call(port)).status).toBe(201);
		const limited = await call(port);
		expect(limited.status).toBe(429);
		expect(limited.headers["retry-after"]).toBe("2");
		t += 2000;
		expect((await call(port)).status).toBe(201);
	});

	it("rejects a body larger than the cap before waking", async () => {
		const { port, wakes } = await setup({ limits: { maxBodyBytes: 10 } });
		const res = await call(port, { method: "POST", body: "x".repeat(50) });
		expect(res.status).toBe(413);
		expect(wakes()).toBe(0);
	});

	it("never binds to all interfaces", async () => {
		const waker = new Waker({
			sleep: {} as SleepSupport,
			clock: { now: () => 0 },
		});
		await expect(waker.listen("0.0.0.0", 0)).rejects.toThrow(/all interfaces/);
	});
});
