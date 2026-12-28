import { type Database, service } from "@wcws/db";
import { and, eq, inArray } from "drizzle-orm";

const OWNED_TTL_MS = 30_000;
const FOREIGN_TTL_MS = 5_000;
const MAX_VERDICTS = 4096;

/**
 * Which workload ids an agent may report on: the services of its own organization that are placed on
 * its node. Verdicts are cached briefly so a heartbeat costs at most one query for unknown ids, and a
 * flood of made-up ids costs one query per few seconds, not one per frame.
 */
export class WorkloadOwnership {
	private readonly verdicts = new Map<string, { owned: boolean; until: number }>();

	constructor(
		private readonly db: Database,
		private readonly nodeId: string,
		private readonly organizationId: string,
		private readonly now: () => number = Date.now,
	) {}

	/** The subset of `ids` that belong to services placed on this node. */
	async owned(ids: readonly string[]): Promise<Set<string>> {
		const at = this.now();
		const unknown: string[] = [];
		for (const id of new Set(ids)) {
			const hit = this.verdicts.get(id);
			if (!hit || hit.until <= at) unknown.push(id);
		}
		if (unknown.length > 0) {
			const rows = await this.db
				.select({ id: service.id })
				.from(service)
				.where(
					and(
						inArray(service.id, unknown),
						eq(service.nodeId, this.nodeId),
						eq(service.organizationId, this.organizationId),
					),
				);
			const found = new Set(rows.map((r) => r.id));
			if (this.verdicts.size + unknown.length > MAX_VERDICTS) this.verdicts.clear();
			for (const id of unknown) {
				const owned = found.has(id);
				this.verdicts.set(id, { owned, until: at + (owned ? OWNED_TTL_MS : FOREIGN_TTL_MS) });
			}
		}
		const out = new Set<string>();
		for (const id of ids) if (this.verdicts.get(id)?.owned) out.add(id);
		return out;
	}
}
