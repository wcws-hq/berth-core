import { databaseDump } from "@wcws/db";
import { AppError, DUMP_MAX_BYTES, DUMP_PART_MAX_BYTES, dumpFormatsFor } from "@wcws/shared";
import { databaseCatalog } from "@wcws/templates";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, type OrgContext } from "../../trpc";
import { iso } from "../../util";
import { displayFilename } from "../upload/http";
import { DUMP_UPLOAD_PREFIX } from "./dump-http";
import { type DumpRow, dumpOfService, importRunning, openDump, removeDumpFile } from "./dump-store";
import { assertDumpCapable, loadTarget } from "./import-service";
import { loadDatabase } from "./service";

const Id = z.string().min(1).max(64);

export const DumpCreateInput = z.object({
	id: Id,
	/** The name of the file being uploaded, for display. A dump piped from a command has none. */
	filename: z.string().max(1024).optional(),
});
export type DumpCreateInput = z.infer<typeof DumpCreateInput>;

function toView(row: DumpRow) {
	return {
		id: row.id,
		status: row.status,
		/** Bytes received so far; the size of the file once the dump is ready. */
		sizeBytes: row.sizeBytes,
		format: row.format,
		filename: row.filename,
		sha256: row.sha256,
		expiresAt: iso(row.expiresAt),
		createdAt: iso(row.createdAt),
	};
}

/** The dump file waiting for this database, or null. Polled while an upload from another machine is in progress. */
export async function dumpStatus(ctx: OrgContext, input: { id: string }) {
	const database = await loadDatabase(ctx, input.id);
	const row = await dumpOfService(ctx.deps.db, database.id);
	return row ? toView(row) : null;
}

const importIsRunning = () =>
	new AppError(
		"CONFLICT",
		"An import into this database is running. Wait for it or cancel it before you change its dump file.",
	);

/**
 * Opens an empty dump for this database and returns the token that uploads into it, once. A dump the database
 * already had is replaced. Needs `service:update` on top of `database:import`, a database that can be filled from a
 * file at all, and a node whose agent can fetch one, so nobody uploads gigabytes that cannot be imported.
 */
export async function dumpCreate(ctx: OrgContext, input: DumpCreateInput) {
	const t = await loadTarget(ctx, input.id);
	if (dumpFormatsFor(t.engine).length === 0) {
		throw new AppError(
			"BAD_REQUEST",
			`A ${databaseCatalog[t.engine].label} database is imported from a running server, not from a dump file. Use a connection URL.`,
		);
	}
	await assertDumpCapable(ctx, t.nodeId);
	if (await importRunning(ctx.deps.db, t.serviceId)) throw importIsRunning();
	const filename = displayFilename(input.filename);
	const opened = await ctx.withTx(async (tx) => {
		const [replaced] = await tx
			.delete(databaseDump)
			.where(eq(databaseDump.serviceId, t.serviceId))
			.returning({ id: databaseDump.id });
		const dump = await openDump(tx, {
			organizationId: ctx.org.orgId,
			serviceId: t.serviceId,
			createdBy: ctx.user.id,
			filename,
		});
		await audit.record(
			ctx,
			{
				action: "database.dump_create",
				resourceType: "service",
				resourceId: t.serviceId,
				resourceName: t.serviceName,
				metadata: { dumpId: dump.row.id, filename, replaced: replaced?.id ?? null },
			},
			tx,
		);
		return { ...dump, replaced: replaced?.id ?? null };
	});
	if (opened.replaced) await removeDumpFile(ctx.deps.config, opened.replaced);
	const base = `${ctx.deps.config.baseUrl}${DUMP_UPLOAD_PREFIX}`;
	return {
		dump: toView(opened.row),
		/** Shown once. It can add parts to this dump and end it, and nothing else. */
		token: opened.token,
		uploadUrl: `${base}/${opened.row.id}`,
		scriptUrl: `${base}/upload.sh`,
		partBytes: DUMP_PART_MAX_BYTES,
		maxBytes: DUMP_MAX_BYTES,
	};
}

/** Discards the dump file of this database, complete or not. Answers the same when there was none. */
export async function dumpDelete(ctx: OrgContext, input: { id: string }) {
	if (!ctx.perms.has("service:update")) {
		throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
	const database = await loadDatabase(ctx, input.id);
	if (await importRunning(ctx.deps.db, database.id)) throw importIsRunning();
	const removed = await ctx.withTx(async (tx) => {
		const [row] = await tx
			.delete(databaseDump)
			.where(eq(databaseDump.serviceId, database.id))
			.returning();
		if (!row) return null;
		await audit.record(
			ctx,
			{
				action: "database.dump_delete",
				resourceType: "service",
				resourceId: database.id,
				resourceName: database.name,
				metadata: {
					dumpId: row.id,
					reason: "discarded",
					status: row.status,
					size: row.sizeBytes,
				},
			},
			tx,
		);
		return row;
	});
	if (removed) await removeDumpFile(ctx.deps.config, removed.id);
	return { ok: true as const };
}
