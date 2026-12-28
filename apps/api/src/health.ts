import type { Socket } from "node:net";

export type ProbeResult = { ok: boolean; error?: string };

/** Run `fn`, reporting failure for a rejection or when it takes longer than `timeoutMs`. */
export async function probe(fn: () => Promise<void>, timeoutMs: number): Promise<ProbeResult> {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => timeout.reject(new Error("timed out")), timeoutMs);
	try {
		await Promise.race([fn(), timeout.promise]);
		return { ok: true };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : "failed" };
	} finally {
		clearTimeout(timer);
	}
}

export type ReadinessReport = {
	ok: boolean;
	draining: boolean;
	/** Names of the critical loops whose check failed. */
	failing: string[];
};

/**
 * What `/readyz` asks beyond the database: the loops the product cannot work without (deploy
 * engine, agent gateway) and whether the process has begun shutting down. `/healthz` stays a
 * plain "the process answers" check, so a stuck dependency never gets the process restarted by
 * a liveness probe; only readiness fails.
 */
export class Readiness {
	private draining = false;
	private readonly checks = new Map<string, () => boolean>();
	private readonly streams = new Set<Socket>();

	/** Register a critical loop. `check` must be cheap and synchronous. */
	require(name: string, check: () => boolean): void {
		this.checks.set(name, check);
	}

	/** From now on `/readyz` answers 503 and new requests are refused, so a load balancer stops sending traffic. */
	startDraining(): void {
		this.draining = true;
	}

	get isDraining(): boolean {
		return this.draining;
	}

	/** Remember a socket that carries a never-ending response (server-sent events) so shutdown can cut it. */
	trackStream(socket: Socket): void {
		this.streams.add(socket);
		socket.once("close", () => this.streams.delete(socket));
	}

	/** Destroy every tracked stream socket; browsers reconnect to whichever instance is up. Returns how many. */
	destroyStreams(): number {
		const count = this.streams.size;
		for (const socket of this.streams) socket.destroy();
		this.streams.clear();
		return count;
	}

	evaluate(): ReadinessReport {
		const failing: string[] = [];
		for (const [name, check] of this.checks) {
			let ok = false;
			try {
				ok = check();
			} catch {
				// A check that throws counts as failing.
			}
			if (!ok) failing.push(name);
		}
		return { ok: failing.length === 0 && !this.draining, draining: this.draining, failing };
	}
}
