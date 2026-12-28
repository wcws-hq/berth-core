/**
 * Browser side of the terminal frame protocol (see apps/api/README.md, "Browser terminal").
 * One JSON object per text frame in each direction.
 */

export type ExitReason =
	| "shell_exit"
	| "idle_timeout"
	| "max_duration"
	| "node_lost"
	| "server_shutdown"
	| "output_backlog";

export type ServerFrame =
	| {
			type: "ready";
			shell: string;
			cols: number;
			rows: number;
			idleTimeoutSec: number;
			maxSessionSec: number;
	  }
	| { type: "output"; data: string }
	| { type: "exit"; reason: ExitReason; message: string }
	| { type: "error"; message: string }
	| { type: "pong" };

/** Keeps the JSON frame well under the server's 64 KiB limit even when every character needs escaping. */
const INPUT_CHUNK_CHARS = 8192;
const PING_INTERVAL_MS = 25_000;

/** `engine` opens a database's own client (psql, mysql, mongosh, redis-cli) instead of a shell. */
export type TerminalMode = "shell" | "engine";

export function terminalUrl(
	location: Pick<Location, "protocol" | "host">,
	serviceId: string,
	size: { cols: number; rows: number },
	mode: TerminalMode = "shell",
): string {
	const scheme = location.protocol === "https:" ? "wss" : "ws";
	const query = new URLSearchParams({ cols: String(size.cols), rows: String(size.rows) });
	if (mode === "engine") query.set("mode", mode);
	return `${scheme}://${location.host}/ws/terminal/${encodeURIComponent(serviceId)}?${query}`;
}

/** Split pasted text into frames below the limit without cutting a surrogate pair in half. */
export function splitInput(data: string, max: number = INPUT_CHUNK_CHARS): string[] {
	const chunks: string[] = [];
	let start = 0;
	while (start < data.length) {
		let end = Math.min(start + max, data.length);
		const last = data.charCodeAt(end - 1);
		if (end < data.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
		chunks.push(data.slice(start, end));
		start = end;
	}
	return chunks;
}

const EXIT_REASONS: ReadonlySet<string> = new Set([
	"shell_exit",
	"idle_timeout",
	"max_duration",
	"node_lost",
	"server_shutdown",
	"output_backlog",
]);

/** Parse and validate one server frame; anything unexpected is dropped rather than trusted. */
export function parseServerFrame(text: string): ServerFrame | null {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof json !== "object" || json === null) return null;
	const f = json as Record<string, unknown>;
	switch (f.type) {
		case "ready":
			return typeof f.shell === "string" &&
				typeof f.cols === "number" &&
				typeof f.rows === "number" &&
				typeof f.idleTimeoutSec === "number" &&
				typeof f.maxSessionSec === "number"
				? {
						type: "ready",
						shell: f.shell,
						cols: f.cols,
						rows: f.rows,
						idleTimeoutSec: f.idleTimeoutSec,
						maxSessionSec: f.maxSessionSec,
					}
				: null;
		case "output":
			return typeof f.data === "string" ? { type: "output", data: f.data } : null;
		case "exit":
			return typeof f.reason === "string" &&
				EXIT_REASONS.has(f.reason) &&
				typeof f.message === "string"
				? { type: "exit", reason: f.reason as ExitReason, message: f.message }
				: null;
		case "error":
			return typeof f.message === "string" ? { type: "error", message: f.message } : null;
		case "pong":
			return { type: "pong" };
		default:
			return null;
	}
}

export type TerminalPhase =
	| { phase: "idle" }
	| { phase: "connecting" }
	| { phase: "connected"; shell: string; idleTimeoutSec: number; maxSessionSec: number }
	| { phase: "closed"; message: string; clean: boolean }
	| { phase: "failed"; message: string };

const CLOSE_TEXT: Record<number, string> = {
	1009: "The server closed the connection because a frame was too large.",
	1013: "The server closed the connection because the browser could not keep up with the output.",
};

/** Why a socket that never opened was refused. The upgrade answer is not visible to scripts, so this is advice. */
export const REFUSED_TEXT =
	"The terminal could not be opened. You may lack the terminal:exec permission, already have 3 terminals open, or the server may be offline.";

/** The state after the socket closes, given what the server already told us. */
export function closedState(
	prev: TerminalPhase,
	event: { code: number; wasOpen: boolean },
	exit: { reason: ExitReason; message: string } | null,
	error: string | null,
): TerminalPhase {
	if (error) return { phase: "failed", message: error };
	if (exit) return { phase: "closed", message: exit.message, clean: exit.reason === "shell_exit" };
	if (!event.wasOpen) return { phase: "failed", message: REFUSED_TEXT };
	if (prev.phase === "closed" || prev.phase === "failed") return prev;
	return {
		phase: "closed",
		message: CLOSE_TEXT[event.code] ?? "The connection was lost. The shell session has ended.",
		clean: false,
	};
}

export interface ConnectionHandlers {
	onFrame(frame: ServerFrame): void;
	onState(state: TerminalPhase): void;
}

type SocketLike = Pick<WebSocket, "send" | "close" | "readyState"> & {
	onopen: ((ev: Event) => void) | null;
	onmessage: ((ev: MessageEvent) => void) | null;
	onclose: ((ev: CloseEvent) => void) | null;
	onerror: ((ev: Event) => void) | null;
};
export type SocketFactory = (url: string) => SocketLike;

const OPEN = 1;

/**
 * One terminal session over one socket. A connection is single use: after it closes, `connect` again
 * (a new shell, and a new audit entry) rather than reviving it.
 */
export class TerminalConnection {
	private socket: SocketLike | null = null;
	private state: TerminalPhase = { phase: "idle" };
	private exit: { reason: ExitReason; message: string } | null = null;
	private error: string | null = null;
	private ping: ReturnType<typeof setInterval> | null = null;
	private opened = false;

	constructor(
		private readonly handlers: ConnectionHandlers,
		private readonly makeSocket: SocketFactory = (url) => new WebSocket(url),
		private readonly timers: { every: typeof setInterval; clear: typeof clearInterval } = {
			every: setInterval,
			clear: clearInterval,
		},
	) {}

	private set(next: TerminalPhase): void {
		this.state = next;
		this.handlers.onState(next);
	}

	connect(url: string): void {
		if (this.socket) throw new Error("This connection was already used.");
		this.set({ phase: "connecting" });
		const socket = this.makeSocket(url);
		this.socket = socket;
		socket.onopen = () => {
			this.opened = true;
			this.ping = this.timers.every(() => this.send({ type: "ping" }), PING_INTERVAL_MS);
		};
		socket.onmessage = (ev) => {
			if (typeof ev.data !== "string") return;
			const frame = parseServerFrame(ev.data);
			if (!frame) return;
			if (frame.type === "ready") {
				this.set({
					phase: "connected",
					shell: frame.shell,
					idleTimeoutSec: frame.idleTimeoutSec,
					maxSessionSec: frame.maxSessionSec,
				});
			} else if (frame.type === "exit") {
				this.exit = { reason: frame.reason, message: frame.message };
			} else if (frame.type === "error") {
				this.error = frame.message;
			}
			this.handlers.onFrame(frame);
		};
		socket.onclose = (ev) => {
			if (this.ping) this.timers.clear(this.ping);
			this.ping = null;
			this.set(
				closedState(this.state, { code: ev.code, wasOpen: this.opened }, this.exit, this.error),
			);
		};
		// The close event that follows carries the outcome.
		socket.onerror = () => undefined;
	}

	private send(frame: Record<string, unknown>): void {
		if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(frame));
	}

	input(data: string): void {
		for (const chunk of splitInput(data)) this.send({ type: "input", data: chunk });
	}

	resize(cols: number, rows: number): void {
		this.send({ type: "resize", cols, rows });
	}

	close(): void {
		this.socket?.close(1000, "closed by user");
	}
}
