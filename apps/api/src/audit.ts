import { appendAudit, type DbOrTx } from "@wcws/db";
import type { AuditAction } from "@wcws/shared";
import type { Context } from "./context";

export type AuditEntry = {
	action: AuditAction;
	resourceType?: string;
	resourceId?: string;
	resourceName?: string;
	/** Must not contain secret values. */
	metadata?: Record<string, unknown>;
};

type AuditContext = Pick<
	Context,
	"deps" | "requestId" | "ip" | "userAgent" | "user" | "org" | "apiKeyId"
>;

export const audit = {
	/**
	 * Append a hash-chained audit entry for the calling user in their active organization.
	 * Pass the transaction of the mutation being recorded so both commit or roll back together.
	 */
	record(ctx: AuditContext, entry: AuditEntry, db: DbOrTx = ctx.deps.db) {
		return appendAudit(db, {
			organizationId: ctx.org?.orgId ?? null,
			actorType: ctx.apiKeyId ? "apiKey" : ctx.user ? "user" : "system",
			actorId: ctx.apiKeyId ?? ctx.user?.id ?? null,
			actorLabel: ctx.user?.email ?? null,
			action: entry.action,
			resourceType: entry.resourceType,
			resourceId: entry.resourceId,
			resourceName: entry.resourceName,
			metadata: entry.metadata,
			ip: ctx.ip,
			userAgent: ctx.userAgent,
			requestId: ctx.requestId,
		});
	},
};
