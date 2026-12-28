import { verifyAuditChain } from "@wcws/db";
import { type CliSettings, withDb } from "../context";
import type { Io } from "../io";

const REASONS: Record<string, string> = {
	hash_mismatch: "an entry was changed",
	link_mismatch: "an entry was removed or inserted",
	gap: "an entry is missing",
	key_unavailable:
		"the key for a keyed entry is not available: check the master key of this server",
	downgrade: "an unkeyed entry follows keyed ones",
};

export async function auditVerify(s: CliSettings, io: Io): Promise<number> {
	const result = await withDb(s, (h) => verifyAuditChain(h.db));
	if (result.valid) {
		io.out(`audit chain valid: ${result.entries} entries, head ${result.headHash}`);
		io.out(
			result.keyedFromSeq === null
				? "The chain is not keyed yet: it detects accidental or partial edits, and anyone who can write the database can rebuild it."
				: `Keyed with the master key from entry ${result.keyedFromSeq}: edits by someone without that key are detected. Write the head hash down somewhere the database cannot reach to also notice entries cut off the end.`,
		);
		return 0;
	}
	io.err(
		`audit chain BROKEN at seq ${result.brokenAtSeq} (${REASONS[result.reason] ?? result.reason}) after ${result.entries} valid entries`,
	);
	return 1;
}
