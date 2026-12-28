import {
	AppError,
	type CheckConfig,
	type HttpCheckConfig,
	judgeHttpAnswer,
	judgeTlsPeer,
	PROBE_MAX_BODY_BYTES,
	PROBE_MAX_REDIRECTS,
	type ProbeResult,
	tlsDaysLeft,
} from "@wcws/shared";
import {
	type OutboundFetch,
	outboundFetch,
	type SafeSocketRequest,
	SERVER_UNREACHABLE,
	safeTcpConnect,
	safeTlsPeer,
} from "../../safe-fetch";

/** Everything a control plane probe does on the network. Tests give it a local server or a fake. */
export type ProbeTransport = {
	fetch: OutboundFetch;
	tcp: (req: SafeSocketRequest) => Promise<void>;
	tls: (req: SafeSocketRequest) => Promise<{ expiresAt: string; authorized: boolean }>;
};

/** The production transport: the SSRF-guarded fetch (replaceable through `setOutboundFetch`) and guarded sockets. */
export const systemTransport: ProbeTransport = {
	fetch: (req) => outboundFetch(req),
	tcp: safeTcpConnect,
	tls: safeTlsPeer,
};

const USER_AGENT = "wcws-uptime/1";

/**
 * A short reason for a failed probe. The SSRF guard's own messages say nothing about the network; for a transport
 * failure only the class of the error is kept (`details` of the AppError is for the logs, never copied).
 */
function reasonOf(e: unknown): string {
	if (!(e instanceof AppError)) return "The target could not be reached.";
	if (e.message !== SERVER_UNREACHABLE) return e.message;
	const cause = typeof e.details?.cause === "string" ? e.details.cause : "";
	if (/timeout/i.test(cause)) return "Timed out.";
	if (/ECONNREFUSED/.test(cause)) return "Connection refused.";
	if (/ECONNRESET|socket hang up/i.test(cause)) return "Connection reset.";
	if (/certificate|self[- ]signed|CERT_|issuer/i.test(cause)) {
		return "The TLS certificate could not be verified.";
	}
	return "The target could not be reached.";
}

/** The redirect target when it stays on the same host over https, otherwise null. */
function sameHostHttps(from: URL, location: string): URL | null {
	try {
		const next = new URL(location, from);
		return next.protocol === "https:" && next.host === from.host && next.username === ""
			? next
			: null;
	} catch {
		return null;
	}
}

type Clock = () => number;

const elapsed = (clock: Clock, started: number): number =>
	Math.max(0, Math.round(clock() - started));

async function probeHttp(
	config: HttpCheckConfig,
	timeoutMs: number,
	transport: ProbeTransport,
	clock: Clock,
	started: number,
): Promise<ProbeResult> {
	let url = new URL(config.url);
	let tlsExpiresAt: string | null = null;
	for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop++) {
		const remaining = timeoutMs - (clock() - started);
		if (remaining <= 0)
			return { ok: false, latencyMs: elapsed(clock, started), error: "Timed out." };
		const response = await transport.fetch({
			url,
			method: config.method,
			timeoutMs: remaining,
			maxBytes: PROBE_MAX_BODY_BYTES,
			truncateAtMax: true,
			verifyTls: config.verifyTls,
			allowPlainHttp: true,
			headers: { accept: "*/*", "user-agent": USER_AGENT },
		});
		tlsExpiresAt = response.tlsExpiresAt ?? tlsExpiresAt;
		const days = tlsExpiresAt === null ? null : tlsDaysLeft(tlsExpiresAt, new Date(clock()));
		const tls = days === null ? {} : { tlsDaysLeft: days };
		const latencyMs = elapsed(clock, started);
		const location = response.headers.location;
		const redirected =
			response.status >= 300 && response.status < 400 && typeof location === "string";
		if (redirected && config.followRedirects) {
			const next = sameHostHttps(url, location);
			if (next === null) {
				return {
					ok: false,
					statusCode: response.status,
					latencyMs,
					error: "A redirect to a different host or to plain http was not followed.",
					...tls,
				};
			}
			url = next;
			continue;
		}
		const judged = judgeHttpAnswer(config, { status: response.status, body: response.body });
		return judged.ok
			? { ok: true, statusCode: response.status, latencyMs, ...tls }
			: { ok: false, statusCode: response.status, latencyMs, error: judged.error, ...tls };
	}
	return { ok: false, latencyMs: elapsed(clock, started), error: "Too many redirects." };
}

/**
 * Run one check from the control plane. Every connection goes through the SSRF guard: public addresses only, no
 * redirects except same-host https when the check allows them, size and time capped. Never rejects.
 */
export async function probeFromControlPlane(
	config: CheckConfig,
	timeoutSec: number,
	transport: ProbeTransport = systemTransport,
	clock: Clock = Date.now,
): Promise<ProbeResult> {
	const started = clock();
	const timeoutMs = timeoutSec * 1000;
	try {
		switch (config.type) {
			case "http":
				return await probeHttp(config, timeoutMs, transport, clock, started);
			case "tcp":
				await transport.tcp({ host: config.host, port: config.port, timeoutMs });
				return { ok: true, latencyMs: elapsed(clock, started) };
			case "tls-expiry": {
				const peer = await transport.tls({ host: config.host, port: config.port, timeoutMs });
				const judged = judgeTlsPeer(peer, new Date(clock()));
				const latencyMs = elapsed(clock, started);
				if (judged.ok) return { ok: true, latencyMs, tlsDaysLeft: judged.tlsDaysLeft };
				return {
					ok: false,
					latencyMs,
					error: judged.error,
					...(judged.tlsDaysLeft === undefined ? {} : { tlsDaysLeft: judged.tlsDaysLeft }),
				};
			}
		}
	} catch (e) {
		return { ok: false, latencyMs: elapsed(clock, started), error: reasonOf(e) };
	}
}
