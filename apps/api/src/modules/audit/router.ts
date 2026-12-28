import { GENESIS_HASH } from "@wcws/crypto";
import { auditLog, verifyAuditChain } from "@wcws/db";
import { AUDIT_ACTIONS } from "@wcws/shared";
import { and, desc, eq, gte, ilike, lt, lte, or } from "drizzle-orm";
import { z } from "zod";
import { MAX_PAGE } from "../../pagination";
import { operatorProcedure, orgProcedure, router } from "../../trpc";
import { iso } from "../../util";

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export const auditRouter = router({
	/** Newest first. The cursor is the `seq` of the last row returned. */
	list: orgProcedure("audit", "read")
		.input(
			z.object({
				limit: z.number().int().min(1).max(MAX_PAGE).default(50),
				cursor: z
					.string()
					.regex(/^\d{1,15}$/)
					.optional(),
				action: z.enum(AUDIT_ACTIONS).optional(),
				actorId: z.string().max(64).optional(),
				resourceType: z.string().max(64).optional(),
				resourceId: z.string().max(128).optional(),
				from: z.iso.datetime().optional(),
				to: z.iso.datetime().optional(),
				search: z.string().trim().min(1).max(100).optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const pattern = input.search ? `%${escapeLike(input.search)}%` : undefined;
			const rows = await ctx.deps.db
				.select()
				.from(auditLog)
				.where(
					and(
						eq(auditLog.organizationId, ctx.org.orgId),
						input.cursor ? lt(auditLog.seq, Number(input.cursor)) : undefined,
						input.action ? eq(auditLog.action, input.action) : undefined,
						input.actorId ? eq(auditLog.actorId, input.actorId) : undefined,
						input.resourceType ? eq(auditLog.resourceType, input.resourceType) : undefined,
						input.resourceId ? eq(auditLog.resourceId, input.resourceId) : undefined,
						input.from ? gte(auditLog.ts, new Date(input.from)) : undefined,
						input.to ? lte(auditLog.ts, new Date(input.to)) : undefined,
						pattern
							? or(ilike(auditLog.resourceName, pattern), ilike(auditLog.actorLabel, pattern))
							: undefined,
					),
				)
				.orderBy(desc(auditLog.seq))
				.limit(input.limit + 1);
			const items = rows.slice(0, input.limit).map((r) => ({
				id: r.id,
				seq: r.seq,
				ts: iso(r.ts),
				action: r.action,
				actorType: r.actorType,
				actorId: r.actorId,
				actorLabel: r.actorLabel,
				resourceType: r.resourceType,
				resourceId: r.resourceId,
				resourceName: r.resourceName,
				metadata: r.metadata,
				ip: r.ip,
				requestId: r.requestId,
				hash: r.hash,
			}));
			const last = items[items.length - 1];
			return { items, nextCursor: rows.length > input.limit && last ? String(last.seq) : null };
		}),

	/**
	 * The newest entry of the instance-wide chain: its position and hash. Write it down somewhere the database cannot
	 * reach (a note, a ticket, another system); a later verification that still finds this entry in place, with this
	 * hash, shows the log was not cut back past it. Only the operator organization sees it, because the chain spans
	 * every organization.
	 */
	head: operatorProcedure("audit", "read").query(async ({ ctx }) => {
		const row = (
			await ctx.deps.db
				.select({ seq: auditLog.seq, hash: auditLog.hash, ts: auditLog.ts })
				.from(auditLog)
				.orderBy(desc(auditLog.seq))
				.limit(1)
		)[0];
		return {
			seq: row?.seq ?? 0,
			headHash: row?.hash ?? GENESIS_HASH,
			at: row ? iso(row.ts) : null,
			keyed: row?.hash.startsWith("h1.") ?? false,
		};
	}),

	/**
	 * Re-walks the whole instance-wide chain (a deleted or edited row anywhere breaks it). Only
	 * positions are reported, never other organizations' content.
	 */
	verifyChain: orgProcedure("audit", "read")
		.meta({ rateLimit: { name: "audit.verify", max: 6, windowSec: 60 } })
		.mutation(async ({ ctx }) => {
			const result = await verifyAuditChain(ctx.deps.db);
			if (result.valid) {
				return {
					valid: true as const,
					entries: result.entries,
					headHash: result.headHash,
					keyedFromSeq: result.keyedFromSeq,
				};
			}
			return {
				valid: false as const,
				entries: result.entries,
				brokenAtSeq: result.brokenAtSeq,
				reason: result.reason,
			};
		}),
});
