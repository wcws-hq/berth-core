import { rotateKeyring } from "@wcws/crypto";
import { appendAudit, ENVELOPE_COLUMNS } from "@wcws/db";
import { eq, isNotNull } from "drizzle-orm";
import { CliError, type CliSettings, withDb } from "../context";
import type { Io } from "../io";

type RotationReport = {
	version: number;
	columns: { column: string; rewrapped: number; current: number }[];
};

/**
 * Add a new master key version, then re-encrypt every envelope column under it in one transaction.
 * Order matters: the key file is updated first and keeps old versions, so a failure part-way
 * leaves everything decryptable and the command can simply be run again. A decrypt failure aborts
 * (and rolls back) the whole rewrap; it is never skipped.
 */
export async function rotateKeys(s: CliSettings, io: Io): Promise<number> {
	if (s.envKey) {
		throw new CliError(
			"The master key comes from WCWS_SECRET_KEY; rotate it in your secret manager and re-encrypt with a keyring file instead.",
		);
	}
	const keyring = rotateKeyring(s.keysDir);
	io.out(`master key rotated: current version is now ${keyring.currentVersion}`);

	const report = await withDb(s, ({ db }) =>
		db.transaction(async (tx): Promise<RotationReport> => {
			const columns: RotationReport["columns"] = [];
			for (const col of ENVELOPE_COLUMNS) {
				const rows = (await tx
					.select({ key: col.keyColumn, value: col.valueColumn })
					.from(col.table)
					.where(isNotNull(col.valueColumn))
					.for("update")) as { key: string; value: string }[];
				let rewrapped = 0;
				for (const row of rows) {
					if (!keyring.needsRewrap(row.value)) continue;
					const next = keyring.rewrap(row.value, col.aad(row.key));
					await tx
						.update(col.table)
						.set({ [col.property]: next } as never)
						.where(eq(col.keyColumn, row.key));
					rewrapped++;
				}
				columns.push({
					column: `${col.tableName}.${col.columnName}`,
					rewrapped,
					current: rows.length - rewrapped,
				});
			}
			await appendAudit(tx, {
				organizationId: null,
				actorType: "system",
				actorLabel: "wcws-cli",
				action: "settings.update",
				resourceType: "instance",
				metadata: {
					scope: "master-key-rotation",
					version: keyring.currentVersion,
					rewrapped: columns.reduce((n, c) => n + c.rewrapped, 0),
				},
			});
			return { version: keyring.currentVersion, columns };
		}),
	);
	for (const c of report.columns)
		io.out(`  ${c.column}: ${c.rewrapped} rewrapped, ${c.current} already current`);
	io.out(
		"Restart the API so it encrypts new values with the new key. Keep the key file: older versions stay in it.",
	);
	return 0;
}
