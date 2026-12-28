import { getLogger } from "@wcws/logger";
import { type AgentHub, AppError, newId, type StreamHandle, type WorkloadRef } from "@wcws/shared";
import type { RawData, WebSocket } from "ws";
import {
	CLOSE,
	ClientFrameSchema,
	type ExitReason,
	MAX_INPUT_FRAME_BYTES,
	type ServerFrame,
} from "./protocol";

const log = getLogger("terminal");

/** Shells tried in order. The first one that the container can start wins. */
const SHELLS = ["/bin/sh", "/bin/bash"] as const;

/** Output is held back for this long (or until it looks like a real shell) to tell "no shell" from a working one. */
const PROBE_MS = 1500;

export type TerminalLimits = {
	/** No keystrokes or resizes for this long ends the session. */
	idleMs: number;
	/** Hard ceiling on one session, however active. */
	maxMs: number;
	/** Open terminals one user may have at the same time. */
	perUser: number;
	/** Unsent output above which the session is cut off instead of buffering without bound. */
	maxBufferedBytes: number;
	/** How long the first output is held back to detect a container without a shell. 0 disables the check. */
	probeMs: number;
};

export const DEFAULT_TERMINAL_LIMITS: TerminalLimits = {
	idleMs: 15 * 60_000,
	maxMs: 60 * 60_000,
	perUser: 3,
	maxBufferedBytes: 8 * 1024 * 1024,
	probeMs: PROBE_MS,
};

/** Timers go through this so tests can move time by hand. `setTimeout` returns a cancel function. */
export type TerminalClock = { setTimeout(fn: () => void, ms: number): () => void };

export const realClock: TerminalClock = {
	setTimeout(fn, ms) {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
};

type OpenedShell = { handle: StreamHandle; shell: string; release(): void };

type ShellHandlers = {
	onData(channel: "stdout" | "stderr", data: string): void;
	onEnd(reason: string): void;
};

/**
 * What a container prints when it cannot start the shell. Docker opens the exec session first and
 * reports the missing binary as the session's output, so the failure is only visible in the stream.
 */
const NO_SHELL_OUTPUT = /executable file not found|no such file or directory|not found in \$PATH/i;

type Probe = "started" | "no-shell";

/**
 * Open one shell and watch its first output. A shell that ends right away with a "not found" message
 * is reported as `no-shell`; anything else is `started`, and the held-back output is replayed by `release`.
 */
async function probeShell(
	hub: AgentHub,
	nodeId: string,
	ref: WorkloadRef,
	size: { cols: number; rows: number },
	target: ShellTarget,
	handlers: ShellHandlers,
	clock: TerminalClock,
	probeMs: number,
): Promise<{ result: "no-shell" } | { result: "started"; opened: OpenedShell }> {
	const held: Array<["stdout" | "stderr", string]> = [];
	let text = "";
	let ended: string | null = null;
	let settled = false;
	let released = false;
	let cancel: () => void = () => undefined;
	let decide!: (r: Probe) => void;
	const decision = new Promise<Probe>((resolve) => {
		decide = resolve;
	});
	const settle = (r: Probe): void => {
		if (settled) return;
		settled = true;
		cancel();
		decide(r);
	};

	const handle = await hub.openStream(
		nodeId,
		{ kind: "stream.exec", streamId: newId("trm"), ref, command: target.command, ...size },
		{
			onData: (channel, data) => {
				if (released) return handlers.onData(channel, data);
				held.push([channel, data]);
				text += data;
				if (!NO_SHELL_OUTPUT.test(text)) settle("started");
			},
			onEnd: (reason) => {
				if (released) return handlers.onEnd(reason);
				ended = reason;
				settle(NO_SHELL_OUTPUT.test(text) ? "no-shell" : "started");
			},
		},
	);
	if (probeMs <= 0) settle("started");
	else cancel = clock.setTimeout(() => settle("started"), probeMs);

	if ((await decision) === "no-shell") {
		handle.close();
		return { result: "no-shell" };
	}
	return {
		result: "started",
		opened: {
			handle,
			shell: target.label,
			release: () => {
				released = true;
				for (const [channel, data] of held.splice(0)) handlers.onData(channel, data);
				if (ended !== null) handlers.onEnd(ended);
			},
		},
	};
}

/** What `openShell` starts: the default shells, or the one command of an engine shell. */
type ShellTarget = { label: string; command: string[] };

const DEFAULT_SHELLS: readonly ShellTarget[] = SHELLS.map((shell) => ({
	label: shell,
	command: [shell],
}));

/**
 * Open an interactive shell: `/bin/sh`, then `/bin/bash` when the container has no `sh`. An `engine` target is
 * the only candidate instead: a database's own client, started with the credentials of the container's environment.
 */
async function openShell(
	hub: AgentHub,
	nodeId: string,
	ref: WorkloadRef,
	size: { cols: number; rows: number },
	handlers: ShellHandlers,
	clock: TerminalClock,
	probeMs: number,
	engine: ShellTarget | undefined,
): Promise<OpenedShell> {
	for (const target of engine ? [engine] : DEFAULT_SHELLS) {
		try {
			const probe = await probeShell(hub, nodeId, ref, size, target, handlers, clock, probeMs);
			if (probe.result === "started") return probe.opened;
		} catch (err) {
			// Only "this binary cannot start" is worth another shell; offline nodes and limits are not.
			if (!(err instanceof AppError) || err.code !== "RUNTIME_ERROR") throw err;
		}
	}
	throw new AppError(
		"RUNTIME_ERROR",
		engine
			? `The database container could not start ${engine.label}. Check that the database is running.`
			: "This container has no shell (/bin/sh or /bin/bash), so a terminal cannot be opened. Images built from scratch or distroless have none.",
	);
}

const EXIT_MESSAGES: Record<ExitReason, string> = {
	shell_exit: "The shell exited.",
	idle_timeout: "Closed after 15 minutes without input.",
	max_duration: "Closed at the 60 minute session limit.",
	node_lost: "The connection to the node was lost.",
	server_shutdown: "The control plane is shutting down.",
	output_backlog: "Closed because the browser could not keep up with the output.",
};

export type SessionArgs = {
	ws: WebSocket;
	hub: AgentHub;
	nodeId: string;
	ref: WorkloadRef;
	cols: number;
	rows: number;
	clock: TerminalClock;
	limits: TerminalLimits;
	/** Start this database client instead of a shell (the engine terminal of a database). */
	engine?: ShellTarget;
	/** Runs exactly once when the session is over, whatever the reason. */
	onClosed(): void;
};

export type TerminalSession = {
	/** End the session from outside (server shutdown). */
	terminate(reason: ExitReason): void;
};

function rawToString(raw: RawData): string {
	if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
	if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
	return raw.toString("utf8");
}

/**
 * Bridge one browser socket to one exec stream on a node. Every exit path (socket closed, shell exited,
 * timeouts, node lost, errors) funnels through `finish`, which closes the stream on the node and the socket.
 */
export function startSession(args: SessionArgs): TerminalSession {
	const { ws, hub, nodeId, ref, clock, limits } = args;
	let handle: StreamHandle | null = null;
	let finished = false;
	let cancelIdle: (() => void) | null = null;
	let cancelMax: (() => void) | null = null;
	/** Frames that arrive while the shell is still being opened. */
	const early: string[] = [];

	const send = (frame: ServerFrame): void => {
		if (ws.readyState !== ws.OPEN) return;
		ws.send(JSON.stringify(frame));
		if (ws.bufferedAmount > limits.maxBufferedBytes) finish("output_backlog", CLOSE.overloaded);
	};

	function finish(reason: ExitReason | null, code: number = CLOSE.normal): void {
		if (finished) return;
		finished = true;
		cancelIdle?.();
		cancelMax?.();
		try {
			handle?.close();
		} catch (err) {
			log.debug({ err }, "closing the exec stream failed");
		}
		if (ws.readyState === ws.OPEN) {
			if (reason) ws.send(JSON.stringify({ type: "exit", reason, message: EXIT_MESSAGES[reason] }));
			ws.close(code, reason ?? "closed");
		}
		args.onClosed();
	}

	const armIdle = (): void => {
		cancelIdle?.();
		cancelIdle = clock.setTimeout(() => finish("idle_timeout"), limits.idleMs);
	};

	const handleFrame = (text: string): void => {
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			ws.close(CLOSE.policy, "invalid frame");
			return;
		}
		const parsed = ClientFrameSchema.safeParse(json);
		if (!parsed.success) {
			ws.close(CLOSE.policy, "invalid frame");
			return;
		}
		const frame = parsed.data;
		switch (frame.type) {
			case "input":
				armIdle();
				handle?.write(frame.data);
				return;
			case "resize":
				armIdle();
				handle?.resize(frame.cols, frame.rows);
				return;
			case "ping":
				// Keepalives must not keep an abandoned session alive, so they do not reset the idle timer.
				send({ type: "pong" });
				return;
		}
	};

	ws.on("message", (raw, isBinary) => {
		if (isBinary) {
			ws.close(CLOSE.unsupported, "text frames only");
			return;
		}
		const text = rawToString(raw);
		if (Buffer.byteLength(text) > MAX_INPUT_FRAME_BYTES) {
			ws.close(CLOSE.tooBig, "frame too large");
			return;
		}
		if (!handle) {
			if (early.length < 64) early.push(text);
			return;
		}
		handleFrame(text);
	});
	ws.on("close", () => finish(null));
	ws.on("error", (err) => {
		log.debug({ err }, "terminal socket error");
		finish(null);
	});

	cancelMax = clock.setTimeout(() => finish("max_duration"), limits.maxMs);
	armIdle();

	openShell(
		hub,
		nodeId,
		ref,
		{ cols: args.cols, rows: args.rows },
		{
			onData: (_channel, data) => send({ type: "output", data }),
			onEnd: (reason) => finish(reason === "connection lost" ? "node_lost" : "shell_exit"),
		},
		clock,
		limits.probeMs,
		args.engine,
	).then(
		(opened) => {
			if (finished) {
				opened.handle.close();
				return;
			}
			handle = opened.handle;
			send({
				type: "ready",
				shell: opened.shell,
				cols: args.cols,
				rows: args.rows,
				idleTimeoutSec: Math.round(limits.idleMs / 1000),
				maxSessionSec: Math.round(limits.maxMs / 1000),
			});
			opened.release();
			for (const text of early.splice(0)) handleFrame(text);
		},
		(err: unknown) => {
			const message =
				err instanceof AppError ? err.message : "The terminal could not be opened on the node.";
			if (!(err instanceof AppError)) log.error({ err }, "opening the terminal failed");
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message }));
			finish(null, CLOSE.internal);
		},
	);

	return {
		terminate: (reason) => finish(reason, CLOSE.goingAway),
	};
}
