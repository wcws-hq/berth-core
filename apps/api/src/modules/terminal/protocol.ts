import { z } from "zod";

/** Largest text frame a client may send (matches the ws `maxPayload`). Bigger frames close the socket with 1009. */
export const MAX_INPUT_FRAME_BYTES = 64 * 1024;
const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;

/** WebSocket close codes in the private range, so the UI can tell why a session ended. */
export const CLOSE = {
	normal: 1000,
	goingAway: 1001,
	unsupported: 1003,
	policy: 1008,
	tooBig: 1009,
	internal: 1011,
	overloaded: 1013,
} as const;

const Cols = z.number().int().min(MIN_COLS).max(MAX_COLS);
const Rows = z.number().int().min(MIN_ROWS).max(MAX_ROWS);

/** Browser to server. One JSON object per text frame. */
export const ClientFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input"), data: z.string().max(MAX_INPUT_FRAME_BYTES) }),
	z.object({ type: z.literal("resize"), cols: Cols, rows: Rows }),
	z.object({ type: z.literal("ping") }),
]);

const EXIT_REASONS = [
	"shell_exit",
	"idle_timeout",
	"max_duration",
	"node_lost",
	"server_shutdown",
	"output_backlog",
] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

/** Server to browser. */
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

export const TerminalQuerySchema = z.object({
	cols: z.coerce.number().int().min(MIN_COLS).max(MAX_COLS).default(DEFAULT_COLS),
	rows: z.coerce.number().int().min(MIN_ROWS).max(MAX_ROWS).default(DEFAULT_ROWS),
	/** `engine` opens the database's own client (psql, mysql, mongosh, redis-cli) in a database service. */
	mode: z.enum(["shell", "engine"]).default("shell"),
});
