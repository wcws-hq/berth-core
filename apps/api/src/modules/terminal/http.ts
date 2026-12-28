import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { scoped, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type AgentHub, AppError } from "@wcws/shared";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { WebSocketServer } from "ws";
import { audit } from "../../audit";
import { createContext } from "../../context";
import type { Deps } from "../../deps";
import { originAllowed } from "../../http/csrf";
import type { AppEnv } from "../../http/request";
import { addressKey } from "../../rate-limit";
import { engineShell } from "../database/engine-commands";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { getAgentHub } from "../gateway/hub";
import { MAX_INPUT_FRAME_BYTES, TerminalQuerySchema } from "./protocol";
import {
	DEFAULT_TERMINAL_LIMITS,
	realClock,
	startSession,
	type TerminalClock,
	type TerminalLimits,
	type TerminalSession,
} from "./session";

const log = getLogger("terminal");

/** Registered REST/WS routes of this module; the terminal test proves each one is mounted. */
export const TERMINAL_ROUTES = [{ method: "GET", path: "/ws/terminal/:serviceId" }] as const;

const PATH_RE = /^\/ws\/terminal\/([A-Za-z0-9_-]{1,64})$/;
const IP_RULE = { max: 60, windowSec: 60 };
const USER_RULE = { max: 30, windowSec: 60 };

export type TerminalOptions = {
	/** Defaults to the installed gateway hub. */
	hub?: () => AgentHub;
	clock?: TerminalClock;
	limits?: Partial<TerminalLimits>;
};

export type TerminalServer = {
	activeCount(): number;
	/** Close every open terminal (server shutdown). */
	close(): void;
};

const STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	409: "Conflict",
	429: "Too Many Requests",
	500: "Internal Server Error",
	503: "Service Unavailable",
};

/** Answer a refused upgrade as a plain HTTP response and drop the connection. */
function refuse(socket: Duplex, status: number, message: string): void {
	const body = JSON.stringify({ error: message });
	if (socket.writable) {
		socket.write(
			`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\n` +
				"Connection: close\r\nContent-Type: application/json\r\n" +
				`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
		);
	}
	socket.destroy();
}

function clientIp(req: IncomingMessage, deps: Deps): string {
	if (deps.config.trustProxy) {
		const forwarded = String(req.headers["x-forwarded-for"] ?? "")
			.split(",")
			.at(-1)
			?.trim();
		if (forwarded) return forwarded;
	}
	return req.socket.remoteAddress ?? "unknown";
}

/** Open terminals per user. `acquire` returns the release function, or null when the cap is reached. */
class UserSlots {
	private readonly counts = new Map<string, number>();
	constructor(private readonly max: () => number) {}

	acquire(userId: string): (() => void) | null {
		const used = this.counts.get(userId) ?? 0;
		if (used >= this.max()) return null;
		this.counts.set(userId, used + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const left = (this.counts.get(userId) ?? 1) - 1;
			if (left <= 0) this.counts.delete(userId);
			else this.counts.set(userId, left);
		};
	}
}

/**
 * The browser terminal. Upgrade requests to `/ws/terminal/:serviceId` on the API's HTTP server are
 * authenticated with the session cookie (or an API key), Origin-checked, authorized (`terminal:exec`
 * in the active organization), audited and then bridged to a shell in the service's container.
 * Frame protocol: see `apps/api/README.md`.
 */
export function attachTerminal(
	server: Server,
	deps: Deps,
	options: TerminalOptions = {},
): TerminalServer {
	const limits: TerminalLimits = { ...DEFAULT_TERMINAL_LIMITS, ...options.limits };
	const clock = options.clock ?? realClock;
	const hubOf = options.hub ?? getAgentHub;
	const trusted = new Set(deps.config.trustedOrigins);
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_INPUT_FRAME_BYTES,
		perMessageDeflate: false,
	});
	const slots = new UserSlots(() => limits.perUser);
	const sessions = new Set<TerminalSession>();

	async function handle(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const match = PATH_RE.exec(url.pathname);
		if (!match) return refuse(socket, 404, "Not found");
		const serviceId = match[1] ?? "";
		if (req.method !== "GET") return refuse(socket, 405, "Method not allowed");

		const ip = clientIp(req, deps);
		if (
			!originAllowed(
				{
					origin: req.headers.origin,
					hasCookie: Boolean(req.headers.cookie),
					secFetchSite: req.headers["sec-fetch-site"] as string | undefined,
				},
				trusted,
			)
		) {
			log.warn(
				{ origin: req.headers.origin ?? null, ip },
				"rejected cross-origin terminal upgrade",
			);
			return refuse(socket, 403, "Cross-origin request rejected");
		}
		if (!deps.limiter.hit(`ws:terminal:ip:${addressKey(ip)}`, IP_RULE).ok) {
			return refuse(socket, 429, "Too many requests");
		}

		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
		}
		const ctx = await createContext(deps, {
			requestId: randomBytes(9).toString("base64url"),
			ip,
			headers,
			resHeaders: new Headers(),
		});
		if (!ctx.user) return refuse(socket, 401, "Sign in required");
		if (!ctx.org) return refuse(socket, 403, "No active organization");
		if (!ctx.perms.has("terminal:exec")) {
			log.warn({ userId: ctx.user.id, orgId: ctx.org.orgId }, "terminal permission denied");
			return refuse(socket, 403, "You do not have permission to open a terminal");
		}
		if (!deps.limiter.hit(`ws:terminal:user:${ctx.user.id}`, USER_RULE).ok) {
			return refuse(socket, 429, "Too many requests");
		}

		const query = TerminalQuerySchema.safeParse(Object.fromEntries(url.searchParams));
		if (!query.success) return refuse(socket, 400, "Invalid terminal size");
		const { cols, rows, mode } = query.data;

		// Foreign and missing services look the same.
		const orgId = ctx.org.orgId;
		const svc = await scoped(deps.db, orgId).selectOne(service, eq(service.id, serviceId));
		if (!svc) return refuse(socket, 404, "Service not found");
		if (!svc.nodeId) return refuse(socket, 409, "This service is not placed on a node");
		const hub = hubOf();
		if (!hub.isOnline(svc.nodeId)) return refuse(socket, 503, "The node is offline");
		const ref = workloadRef(await loadServiceContext(deps.db, svc.id));
		const database = svc.spec.database;
		if (mode === "engine" && !database) {
			return refuse(socket, 400, "Only a database has an engine terminal");
		}
		const engine = mode === "engine" && database ? engineShell(database.engine) : undefined;

		const release = slots.acquire(ctx.user.id);
		if (!release) {
			return refuse(socket, 429, `At most ${limits.perUser} terminals can be open at once`);
		}
		try {
			await audit.record(ctx, {
				action: "terminal.open",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
				metadata: {
					nodeId: svc.nodeId,
					cols,
					rows,
					via: ctx.via,
					mode,
					...(engine ? { engine: engine.label } : {}),
				},
			});
		} catch (err) {
			release();
			log.error({ err }, "terminal audit failed; refusing the session");
			return refuse(socket, 500, "Internal server error");
		}
		if (socket.destroyed || !socket.writable) {
			release();
			return;
		}
		const nodeId = svc.nodeId;
		wss.handleUpgrade(req, socket, head, (ws) => {
			const session = startSession({
				ws,
				hub,
				nodeId,
				ref,
				cols,
				rows,
				clock,
				limits,
				...(engine ? { engine } : {}),
				onClosed: () => {
					sessions.delete(session);
					release();
				},
			});
			sessions.add(session);
		});
	}

	server.on("upgrade", (req, socket, head) => {
		socket.on("error", (err) => log.debug({ err }, "terminal upgrade socket error"));
		handle(req, socket, head).catch((err: unknown) => {
			if (err instanceof AppError) return refuse(socket, 400, err.message);
			log.error({ err }, "terminal upgrade failed");
			refuse(socket, 500, "Internal server error");
		});
	});

	return {
		activeCount: () => sessions.size,
		close() {
			for (const session of [...sessions]) session.terminate("server_shutdown");
			wss.close();
		},
	};
}

/**
 * The HTTP side of the route: a plain GET (no upgrade) gets a JSON 426 instead of falling through to
 * the SPA. The upgrade itself is handled by `attachTerminal` on the node server.
 */
export function mountTerminalRoutes(app: Hono<AppEnv>): void {
	app.get("/ws/terminal/:serviceId", (c) =>
		c.json({ error: "This endpoint speaks WebSocket" }, 426, { upgrade: "websocket" }),
	);
}
