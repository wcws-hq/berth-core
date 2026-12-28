import { describe, expect, it } from "vitest";
import {
	closedState,
	parseServerFrame,
	REFUSED_TEXT,
	splitInput,
	TerminalConnection,
	type TerminalPhase,
	terminalUrl,
} from "./terminal-client";

class FakeSocket {
	static last: FakeSocket;
	readyState = 0;
	sent: string[] = [];
	closedWith: [number, string] | null = null;
	onopen: ((ev: Event) => void) | null = null;
	onmessage: ((ev: MessageEvent) => void) | null = null;
	onclose: ((ev: CloseEvent) => void) | null = null;
	onerror: ((ev: Event) => void) | null = null;
	constructor(readonly url: string) {
		FakeSocket.last = this;
	}
	send(data: string) {
		this.sent.push(data);
	}
	close(code: number, reason: string) {
		this.closedWith = [code, reason];
	}
	open() {
		this.readyState = 1;
		this.onopen?.(new Event("open"));
	}
	receive(frame: unknown) {
		this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
	}
	drop(code: number) {
		this.readyState = 3;
		this.onclose?.({ code } as CloseEvent);
	}
}

const READY = {
	type: "ready",
	shell: "/bin/sh",
	cols: 100,
	rows: 30,
	idleTimeoutSec: 900,
	maxSessionSec: 3600,
};

function setup() {
	const frames: unknown[] = [];
	const states: TerminalPhase[] = [];
	const intervals: { fn: () => void; ms: number }[] = [];
	const conn = new TerminalConnection(
		{ onFrame: (f) => frames.push(f), onState: (s) => states.push(s) },
		(url) => new FakeSocket(url) as never,
		{
			every: ((fn: () => void, ms: number) => {
				intervals.push({ fn, ms });
				return intervals.length;
			}) as unknown as typeof setInterval,
			clear: (() => undefined) as unknown as typeof clearInterval,
		},
	);
	return { conn, frames, states, intervals };
}

describe("terminalUrl", () => {
	it("uses wss on https and carries the size", () => {
		expect(
			terminalUrl({ protocol: "https:", host: "ctl.example.com" }, "svc_a b", {
				cols: 90,
				rows: 24,
			}),
		).toBe("wss://ctl.example.com/ws/terminal/svc_a%20b?cols=90&rows=24");
		expect(
			terminalUrl({ protocol: "http:", host: "127.0.0.1:5173" }, "svc_1", { cols: 80, rows: 24 }),
		).toMatch(/^ws:\/\/127\.0\.0\.1:5173\//);
	});
});

describe("splitInput", () => {
	it("keeps small input whole and splits large pastes below the limit", () => {
		expect(splitInput("ls\n")).toEqual(["ls\n"]);
		const parts = splitInput("x".repeat(20_000));
		expect(parts.map((p) => p.length)).toEqual([8192, 8192, 3616]);
	});

	it("never cuts a surrogate pair", () => {
		const emoji = "\u{1F600}";
		const parts = splitInput(`a${emoji}${emoji}`, 2);
		expect(parts.join("")).toBe(`a${emoji}${emoji}`);
		for (const p of parts) expect(p).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
	});
});

describe("parseServerFrame", () => {
	it("accepts the documented frames and rejects the rest", () => {
		expect(parseServerFrame(JSON.stringify({ type: "output", data: "hi" }))).toEqual({
			type: "output",
			data: "hi",
		});
		expect(parseServerFrame(JSON.stringify({ type: "pong" }))).toEqual({ type: "pong" });
		expect(parseServerFrame(JSON.stringify(READY))?.type).toBe("ready");
		expect(
			parseServerFrame(JSON.stringify({ type: "exit", reason: "idle_timeout", message: "m" })),
		).toMatchObject({
			reason: "idle_timeout",
		});
		expect(
			parseServerFrame(JSON.stringify({ type: "exit", reason: "mystery", message: "m" })),
		).toBeNull();
		expect(parseServerFrame(JSON.stringify({ type: "output", data: 5 }))).toBeNull();
		expect(parseServerFrame("not json")).toBeNull();
		expect(parseServerFrame("42")).toBeNull();
		expect(parseServerFrame(JSON.stringify({ type: "unknown" }))).toBeNull();
	});
});

describe("closedState", () => {
	it("prefers the server's own explanation", () => {
		const connected: TerminalPhase = {
			phase: "connected",
			shell: "/bin/sh",
			idleTimeoutSec: 1,
			maxSessionSec: 2,
		};
		expect(
			closedState(
				connected,
				{ code: 1000, wasOpen: true },
				{ reason: "shell_exit", message: "The shell exited." },
				null,
			),
		).toEqual({
			phase: "closed",
			message: "The shell exited.",
			clean: true,
		});
		expect(
			closedState(
				connected,
				{ code: 1000, wasOpen: true },
				{ reason: "idle_timeout", message: "Idle." },
				null,
			),
		).toMatchObject({
			clean: false,
		});
		expect(closedState(connected, { code: 1011, wasOpen: true }, null, "no shell")).toEqual({
			phase: "failed",
			message: "no shell",
		});
		expect(
			closedState({ phase: "connecting" }, { code: 1006, wasOpen: false }, null, null),
		).toEqual({
			phase: "failed",
			message: REFUSED_TEXT,
		});
		expect(closedState(connected, { code: 1006, wasOpen: true }, null, null)).toMatchObject({
			phase: "closed",
			clean: false,
		});
	});
});

describe("TerminalConnection", () => {
	it("goes connecting, connected, then relays input, resize and keepalive pings", () => {
		const { conn, states, frames, intervals } = setup();
		conn.connect("ws://x/ws/terminal/svc_1");
		expect(states.at(-1)).toEqual({ phase: "connecting" });
		FakeSocket.last.open();
		expect(intervals[0]?.ms).toBe(25_000);
		FakeSocket.last.receive(READY);
		expect(states.at(-1)).toMatchObject({ phase: "connected", shell: "/bin/sh" });
		conn.input("ls -la\n");
		conn.resize(140, 40);
		intervals[0]?.fn();
		expect(FakeSocket.last.sent.map((s) => JSON.parse(s))).toEqual([
			{ type: "input", data: "ls -la\n" },
			{ type: "resize", cols: 140, rows: 40 },
			{ type: "ping" },
		]);
		FakeSocket.last.receive({ type: "output", data: "total 0\n" });
		expect(frames.at(-1)).toEqual({ type: "output", data: "total 0\n" });
	});

	it("ignores binary and malformed messages and does not send before the socket is open", () => {
		const { conn, frames } = setup();
		conn.connect("ws://x");
		conn.input("early");
		expect(FakeSocket.last.sent).toEqual([]);
		FakeSocket.last.open();
		FakeSocket.last.onmessage?.({ data: new ArrayBuffer(2) } as MessageEvent);
		FakeSocket.last.onmessage?.({ data: "{bad" } as MessageEvent);
		expect(frames).toEqual([]);
	});

	it("reports a server exit as a closed session and refuses reuse", () => {
		const { conn, states } = setup();
		conn.connect("ws://x");
		FakeSocket.last.open();
		FakeSocket.last.receive(READY);
		FakeSocket.last.receive({
			type: "exit",
			reason: "max_duration",
			message: "Closed at the 60 minute session limit.",
		});
		FakeSocket.last.drop(1000);
		expect(states.at(-1)).toEqual({
			phase: "closed",
			message: "Closed at the 60 minute session limit.",
			clean: false,
		});
		expect(() => conn.connect("ws://x")).toThrow("already used");
	});

	it("reports a refused upgrade as failed", () => {
		const { conn, states } = setup();
		conn.connect("ws://x");
		FakeSocket.last.drop(1006);
		expect(states.at(-1)).toEqual({ phase: "failed", message: REFUSED_TEXT });
	});

	it("closes the socket on request", () => {
		const { conn } = setup();
		conn.connect("ws://x");
		conn.close();
		expect(FakeSocket.last.closedWith).toEqual([1000, "closed by user"]);
	});
});

describe("terminalUrl engine mode", () => {
	it("adds mode=engine only for a database client, so a shell URL stays unchanged", () => {
		const where = { protocol: "https:", host: "ctl.example.com" };
		expect(terminalUrl(where, "svc_1", { cols: 90, rows: 24 }, "engine")).toBe(
			"wss://ctl.example.com/ws/terminal/svc_1?cols=90&rows=24&mode=engine",
		);
		expect(terminalUrl(where, "svc_1", { cols: 90, rows: 24 }, "shell")).toBe(
			"wss://ctl.example.com/ws/terminal/svc_1?cols=90&rows=24",
		);
	});
});
