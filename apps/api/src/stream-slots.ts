/**
 * Caps on concurrent long-lived streams (server-sent events). One slot per open stream, counted per
 * user and per organization, so a runaway tab or a script cannot hold the process's sockets and
 * subscriptions hostage. `acquire` returns an idempotent release function, or null at the cap.
 */
export class StreamSlots {
	private readonly byUser = new Map<string, number>();
	private readonly byOrg = new Map<string, number>();

	constructor(
		private readonly perUser: number,
		private readonly perOrg: number,
	) {}

	acquire(userId: string, orgId: string | null): (() => void) | null {
		const users = this.byUser.get(userId) ?? 0;
		const orgs = orgId === null ? 0 : (this.byOrg.get(orgId) ?? 0);
		if (users >= this.perUser || orgs >= this.perOrg) return null;
		this.byUser.set(userId, users + 1);
		if (orgId !== null) this.byOrg.set(orgId, orgs + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			decrement(this.byUser, userId);
			if (orgId !== null) decrement(this.byOrg, orgId);
		};
	}

	/** Open streams, for tests and metrics. */
	get open(): number {
		let total = 0;
		for (const n of this.byUser.values()) total += n;
		return total;
	}
}

function decrement(map: Map<string, number>, key: string): void {
	const left = (map.get(key) ?? 1) - 1;
	if (left <= 0) map.delete(key);
	else map.set(key, left);
}

/**
 * Ties a slot to the life of an async iterable: released when the stream ends, fails, or the
 * consumer stops reading (`return`), whichever comes first.
 */
export function releaseWhenDone<T>(
	source: AsyncIterable<T>,
	release: () => void,
): AsyncIterable<T> {
	return {
		[Symbol.asyncIterator]() {
			const inner = source[Symbol.asyncIterator]();
			return {
				async next() {
					try {
						const result = await inner.next();
						if (result.done) release();
						return result;
					} catch (err) {
						release();
						throw err;
					}
				},
				async return(value?: unknown) {
					release();
					return inner.return ? inner.return(value) : { done: true as const, value: undefined };
				},
				async throw(err?: unknown) {
					release();
					if (inner.throw) return inner.throw(err);
					throw err;
				},
			};
		},
	};
}
