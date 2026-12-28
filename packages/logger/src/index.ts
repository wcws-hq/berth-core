/// <reference path="./pino-roll.d.ts" />

import { AsyncLocalStorage } from "node:async_hooks";
import { Writable } from "node:stream";
import pino, { type DestinationStream, type LogFn, type Logger } from "pino";
import pinoRoll from "pino-roll";

export { type CrashHandlerOptions, installCrashHandlers } from "./crash";

export type LogContext = {
	requestId?: string;
	userId?: string;
	orgId?: string;
	nodeId?: string;
	workloadId?: string;
	deploymentId?: string;
};

export type LogRecord = {
	time: number;
	level: LevelName;
	module: string;
	msg: string;
	[key: string]: unknown;
};

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
type LevelName = (typeof LEVELS)[number];
const LEVEL_NUM: Record<LevelName, number> = {
	trace: 10,
	debug: 20,
	info: 30,
	warn: 40,
	error: 50,
	fatal: 60,
};

export type ModuleLogger = { readonly [L in LevelName]: LogFn } & {
	readonly module: string;
	child(bindings: Record<string, unknown>): ModuleLogger;
};

const context = new AsyncLocalStorage<LogContext>();

export function withLogContext<T>(ctx: LogContext, fn: () => T): T {
	return context.run({ ...context.getStore(), ...ctx }, fn);
}

export function currentLogContext(): LogContext {
	return context.getStore() ?? {};
}

/** Keys whose values must never reach a log sink. Matched at depth 0 and depth 1. */
const SENSITIVE_KEYS = [
	"password",
	"passwd",
	"token",
	"gitToken",
	"secret",
	"secrets",
	"secretAccessKey",
	"accessKeyId",
	"privateKey",
	"privateKeyPem",
	"ageIdentity",
	"authorization",
	"cookie",
	"csrPem",
	"sig",
	"env",
	"apiKey",
	"credentials",
	"dnsProviders",
	"clientSecret",
	"idToken",
];
export const REDACT_PATHS = [
	...SENSITIVE_KEYS,
	...SENSITIVE_KEYS.map((k) => `*.${k}`),
	"req.headers.authorization",
	"req.headers.cookie",
	"headers.authorization",
	"headers.cookie",
];

const CENSOR = "[redacted]";
/** Property names that carry credentials, wherever they appear and however they are spelled. */
const SENSITIVE_KEY =
	/secret|passw|token|credential|private.?key|key.?pem|api.?key|authorization|cookie|webhook.?url|database.?url|signature|passphrase|bearer/i;
/** Names that mention a credential without holding one: ids, counts, hashes, associated data, timestamps. */
const HARMLESS_SUFFIX = /(Id|Ids|Name|Names|Count|Hash|Aad|Length|At|Expires|ExpiresAt)$/;
const MAX_REDACT_DEPTH = 6;
const MAX_REDACT_ARRAY = 200;

function isSensitiveKey(key: string): boolean {
	return SENSITIVE_KEYS.includes(key) || (SENSITIVE_KEY.test(key) && !HARMLESS_SUFFIX.test(key));
}

/** `ancestors` holds the objects on the current path only, so a shared (non-circular) reference is redacted at every place it appears. */
function redactDeep(value: unknown, depth: number, ancestors: Set<object>): unknown {
	if (depth > MAX_REDACT_DEPTH || typeof value !== "object" || value === null) return value;
	if (
		value instanceof Error ||
		value instanceof Date ||
		Buffer.isBuffer(value) ||
		ancestors.has(value)
	) {
		return value;
	}
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (value.length > MAX_REDACT_ARRAY) return value;
			const items = value.map((v) => redactDeep(v, depth + 1, ancestors));
			return items.some((item, i) => item !== value[i]) ? items : value;
		}
		let changed = false;
		const out: Record<string, unknown> = {};
		for (const [key, v] of Object.entries(value)) {
			const next =
				v !== null && v !== undefined && isSensitiveKey(key)
					? CENSOR
					: redactDeep(v, depth + 1, ancestors);
			if (next !== v) changed = true;
			out[key] = next;
		}
		return changed ? out : value;
	} finally {
		ancestors.delete(value);
	}
}

/**
 * Pino's `redact` paths only reach fixed locations. This walks every logged record and blanks any
 * property whose name looks like a credential, so a field added next year is covered without
 * anyone remembering to extend the list above.
 */
function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
	const out = redactDeep(record, 0, new Set());
	return typeof out === "object" && out !== null ? (out as Record<string, unknown>) : record;
}

let rollStream: (Writable & { flushSync?: () => void }) | null = null;

/**
 * Write whatever the log file stream still buffers. For the moment before an exit, so it must never
 * throw: SonicBoom refuses `flushSync` while the file is still opening or once it is closed, and in
 * both cases there is nothing buffered that could be written.
 */
export function flushLogging(): void {
	try {
		rollStream?.flushSync?.();
	} catch {
		// Nothing buffered, or the stream is closed; an exit path has no better option than to carry on.
	}
}

const TOKEN_PATTERNS: [RegExp, string][] = [
	[/wcws_join_v1\.[A-Za-z0-9_-]+/g, "wcws_join_v1.[redacted]"],
	[/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]"],
	[/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@"],
	[
		/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		"[redacted private key]",
	],
];

/** Scrub credential-shaped substrings from free-form text such as command output. */
export function scrubString(input: string): string {
	let out = input;
	for (const [re, repl] of TOKEN_PATTERNS) out = out.replace(re, repl);
	return out;
}

const RING_CAPACITY = 5000;
const ring: LogRecord[] = [];

function pushRing(rec: LogRecord): void {
	ring.push(rec);
	if (ring.length > RING_CAPACITY) ring.splice(0, ring.length - RING_CAPACITY);
}

const ringStream = new Writable({
	write(chunk: Buffer, _enc, cb) {
		for (const line of chunk.toString("utf8").split("\n")) {
			if (!line) continue;
			try {
				const raw = JSON.parse(line) as Record<string, unknown>;
				const levelNum = Number(raw.level);
				const level = LEVELS.find((l) => LEVEL_NUM[l] === levelNum) ?? "info";
				const { time, level: _l, module, msg, ...rest } = raw;
				pushRing({
					time: Number(time),
					level,
					module: typeof module === "string" ? module : "unknown",
					msg: typeof msg === "string" ? msg : "",
					...rest,
				});
			} catch {
				// A malformed line must not break logging; drop it from the ring only.
			}
		}
		cb();
	},
});

export type LogQuery = {
	level?: LevelName;
	module?: string;
	requestId?: string;
	search?: string;
	sinceTs?: number;
	limit?: number;
	/** Applied before the search and the limit, so callers can hide records without leaking them through either. */
	accept?: (record: LogRecord) => boolean;
};

export function queryLogs(q: LogQuery = {}): LogRecord[] {
	const min = LEVEL_NUM[q.level ?? "trace"];
	const needle = q.search?.toLowerCase();
	const out: LogRecord[] = [];
	for (let i = ring.length - 1; i >= 0 && out.length < (q.limit ?? 200); i--) {
		const r = ring[i];
		if (!r) continue;
		if (LEVEL_NUM[r.level] < min) continue;
		if (q.module && r.module !== q.module) continue;
		if (q.requestId && r.requestId !== q.requestId) continue;
		if (q.sinceTs && r.time < q.sinceTs) continue;
		if (q.accept && !q.accept(r)) continue;
		if (needle && !`${r.msg} ${JSON.stringify(r)}`.toLowerCase().includes(needle)) continue;
		out.push(r);
	}
	return out.reverse();
}

export function logModules(): string[] {
	return [...new Set(ring.map((r) => r.module))].sort();
}

export type LoggingOptions = {
	service: string;
	level?: LevelName;
	/** Directory for rotating JSON log files. Omit to disable file output. */
	dir?: string;
	pretty?: boolean;
	/** Extra destination, used by tests. */
	destination?: DestinationStream;
};

let root: Logger = build({ service: "unconfigured" }, [{ stream: ringStream }]);
let generation = 0;

function build(opts: { service: string; level?: LevelName }, streams: pino.StreamEntry[]): Logger {
	return pino(
		{
			level: opts.level ?? "info",
			base: { service: opts.service },
			timestamp: pino.stdTimeFunctions.epochTime,
			redact: { paths: REDACT_PATHS, censor: "[redacted]" },
			mixin: () => currentLogContext(),
			formatters: { level: (_label, number) => ({ level: number }), log: redactRecord },
		},
		pino.multistream(streams),
	);
}

async function prettyStream(): Promise<pino.StreamEntry["stream"] | null> {
	try {
		// Dev-only dependency; a static import would break production installs that omit it.
		const { default: pretty } = await import("pino-pretty");
		return pretty({
			colorize: true,
			ignore: "pid,hostname,service",
			translateTime: "SYS:HH:MM:ss.l",
		});
	} catch {
		return null;
	}
}

export async function initLogging(opts: LoggingOptions): Promise<void> {
	const streams: pino.StreamEntry[] = [{ stream: ringStream }];
	if (opts.destination) {
		streams.push({ stream: opts.destination });
	} else {
		// Pretty output is cosmetic: without the dev dependency fall back to plain JSON lines.
		const pretty = opts.pretty ? await prettyStream() : null;
		streams.push({ stream: pretty ?? process.stdout });
	}
	if (opts.dir) {
		rollStream = await pinoRoll({
			file: `${opts.dir}/${opts.service}`,
			extension: ".log",
			frequency: "daily",
			size: "20m",
			mkdir: true,
			limit: { count: 14 },
		});
		streams.push({ stream: rollStream });
	}
	root = build(opts, streams);
	generation++;
}

function make(module: string, bindings: Record<string, unknown>): ModuleLogger {
	let cached: { gen: number; logger: Logger } | undefined;
	const get = (): Logger => {
		if (!cached || cached.gen !== generation) {
			cached = { gen: generation, logger: root.child({ module, ...bindings }) };
		}
		return cached.logger;
	};
	const logger = { module, child: (b) => make(module, { ...bindings, ...b }) } as {
		-readonly [K in keyof ModuleLogger]: ModuleLogger[K];
	};
	for (const level of LEVELS) {
		logger[level] = ((...args: Parameters<LogFn>) => get()[level](...args)) as LogFn;
	}
	return logger;
}

/** Logger bound to a module name. Safe to create at import time, before `initLogging`. */
export function getLogger(module: string): ModuleLogger {
	return make(module, {});
}
