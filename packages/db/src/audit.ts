import { chainHash, GENESIS_HASH, type Keyring, keyedChainHash } from "@wcws/crypto";
import { newId } from "@wcws/shared";
import { asc, desc, gt, sql } from "drizzle-orm";
import type { DbOrTx } from "./client";
import { auditLog } from "./schema";

export type AuditEntryInput = {
	organizationId: string | null;
	actorType: "user" | "apiKey" | "system" | "agent";
	actorId?: string | null;
	actorLabel?: string | null;
	action: string;
	resourceType?: string | null;
	resourceId?: string | null;
	resourceName?: string | null;
	metadata?: Record<string, unknown>;
	ip?: string | null;
	userAgent?: string | null;
	requestId?: string | null;
};

export type AuditRow = typeof auditLog.$inferSelect;

/** The exact field set covered by the hash. Order does not matter (canonical JSON sorts keys). */
function hashedFields(row: Omit<AuditRow, "prevHash" | "hash">): Record<string, unknown> {
	return {
		id: row.id,
		seq: row.seq,
		organizationId: row.organizationId,
		actorType: row.actorType,
		actorId: row.actorId,
		actorLabel: row.actorLabel,
		action: row.action,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		resourceName: row.resourceName,
		metadata: row.metadata,
		ip: row.ip,
		userAgent: row.userAgent,
		requestId: row.requestId,
		ts: row.ts.toISOString(),
	};
}

/* ------------------------------------------------------------------ keyed links */

const AUDIT_KEY_PURPOSE = "audit-chain";
/** A keyed link's hash is `h1.<master key version>:<hmac>`; an older, unkeyed one is the bare SHA-256 hex. */
const KEYED_HASH_RE = /^h1\.(\d+):([0-9a-f]{64})$/;

let auditKeyring: Keyring | null = null;

/**
 * Chooses the keyring that keys the chain from now on. Every process that writes audit entries (the API, the CLI)
 * calls this once at start-up. The key is derived from the master key, which lives outside the database. With no
 * keyring the chain stays unkeyed, as it was before: a database that holds only plain links still verifies.
 */
export function useAuditKeyring(keyring: Keyring | null): void {
	auditKeyring = keyring;
}

function linkHash(prevHash: string, fields: Record<string, unknown>): string {
	if (!auditKeyring) return chainHash(prevHash, fields);
	const version = auditKeyring.currentVersion;
	const key = auditKeyring.deriveKey(AUDIT_KEY_PURPOSE, version);
	return `h1.${version}:${keyedChainHash(key, prevHash, fields)}`;
}

/**
 * Append one entry to the global hash chain. Runs in a transaction holding a transaction-level
 * advisory lock, so concurrent writers are serialised and `seq` has no gaps or duplicates. Pass a
 * transaction to make the entry atomic with the change it records (it then nests as a savepoint).
 */
export async function appendAudit(db: DbOrTx, input: AuditEntryInput): Promise<AuditRow> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wcws.audit_log'))`);
		const last = (
			await tx
				.select({ seq: auditLog.seq, hash: auditLog.hash })
				.from(auditLog)
				.orderBy(desc(auditLog.seq))
				.limit(1)
		)[0];
		const base: Omit<AuditRow, "prevHash" | "hash"> = {
			id: newId("aud"),
			seq: (last?.seq ?? 0) + 1,
			organizationId: input.organizationId,
			actorType: input.actorType,
			actorId: input.actorId ?? null,
			actorLabel: input.actorLabel ?? null,
			action: input.action,
			resourceType: input.resourceType ?? null,
			resourceId: input.resourceId ?? null,
			resourceName: input.resourceName ?? null,
			// JSON round trip so the hashed value equals what Postgres jsonb returns later.
			metadata: JSON.parse(JSON.stringify(input.metadata ?? {})) as Record<string, unknown>,
			ip: input.ip ?? null,
			userAgent: input.userAgent ?? null,
			requestId: input.requestId ?? null,
			ts: new Date(),
		};
		const prevHash = last?.hash ?? GENESIS_HASH;
		const row: AuditRow = { ...base, prevHash, hash: linkHash(prevHash, hashedFields(base)) };
		await tx.insert(auditLog).values(row);
		return row;
	});
}

export type ChainVerification =
	| {
			valid: true;
			entries: number;
			/** The hash of the newest entry: what to write down somewhere the database cannot reach. */
			headHash: string;
			/** The first entry with a keyed link, or null while the chain is still entirely unkeyed. */
			keyedFromSeq: number | null;
	  }
	| {
			valid: false;
			entries: number;
			brokenAtSeq: number;
			reason: "hash_mismatch" | "link_mismatch" | "gap" | "key_unavailable" | "downgrade";
	  };

/**
 * Re-walk the whole chain. Batched by `seq` so memory stays flat. Unkeyed links (before the switch to a keyed chain)
 * are checked as plain SHA-256; keyed ones need the key derived from the master key version they name, and once a keyed
 * link has been seen every later one must be keyed too.
 */
export async function verifyAuditChain(db: DbOrTx, batchSize = 1000): Promise<ChainVerification> {
	let prevHash = GENESIS_HASH;
	let expectedSeq = 1;
	let cursor = 0;
	let entries = 0;
	let keyedFromSeq: number | null = null;
	for (;;) {
		const rows = await db
			.select()
			.from(auditLog)
			.where(gt(auditLog.seq, cursor))
			.orderBy(asc(auditLog.seq))
			.limit(batchSize);
		if (rows.length === 0) return { valid: true, entries, headHash: prevHash, keyedFromSeq };
		for (const row of rows) {
			const broken = (
				reason: "hash_mismatch" | "link_mismatch" | "gap" | "key_unavailable" | "downgrade",
			) => ({ valid: false, entries, brokenAtSeq: row.seq, reason }) as const;
			if (row.seq !== expectedSeq) return broken("gap");
			if (row.prevHash !== prevHash) return broken("link_mismatch");
			const keyed = KEYED_HASH_RE.exec(row.hash);
			if (keyed) {
				let key: Buffer;
				try {
					if (!auditKeyring) return broken("key_unavailable");
					key = auditKeyring.deriveKey(AUDIT_KEY_PURPOSE, Number(keyed[1]));
				} catch {
					return broken("key_unavailable");
				}
				if (row.hash !== `h1.${keyed[1]}:${keyedChainHash(key, prevHash, hashedFields(row))}`) {
					return broken("hash_mismatch");
				}
				keyedFromSeq ??= row.seq;
			} else {
				if (keyedFromSeq !== null) return broken("downgrade");
				if (chainHash(prevHash, hashedFields(row)) !== row.hash) return broken("hash_mismatch");
			}
			prevHash = row.hash;
			expectedSeq++;
			entries++;
			cursor = row.seq;
		}
	}
}
