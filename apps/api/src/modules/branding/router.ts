import { brandingAsset } from "@wcws/db";
import {
	AppError,
	BRANDING_ASSET_KINDS,
	BRANDING_ASSET_MAX_BYTES,
	BrandingSettingsSchema,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, publicProcedure, router } from "../../trpc";
import { checkBrandingAsset } from "./image";
import {
	assetUrls,
	loadBranding,
	primaryOrganizationId,
	publicBranding,
	saveBranding,
} from "./service";

const MAX_BASE64_CHARS = Math.ceil((BRANDING_ASSET_MAX_BYTES * 4) / 3) + 4;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const Kind = z.enum(BRANDING_ASSET_KINDS);

/** Branding is instance wide and belongs to the first organization; any other organization may read but not change it. */
async function assertPrimary(
	db: Parameters<typeof primaryOrganizationId>[0],
	organizationId: string,
): Promise<void> {
	if ((await primaryOrganizationId(db)) !== organizationId) {
		throw new AppError(
			"FORBIDDEN",
			"Branding is managed by the first organization of this installation.",
		);
	}
}

export const brandingRouter = router({
	/**
	 * What the sign-in page and the shell draw with. Public and secret-free: names, colours, links and the URLs of the
	 * uploaded images. The HTTP layer marks a response that carries only this query as cacheable for a minute.
	 */
	get: publicProcedure
		.meta({ rateLimit: { name: "branding.get", max: 120, windowSec: 60 } })
		.query(({ ctx }) => publicBranding(ctx.deps.db)),

	/** The same, plus whether the caller's organization may change it. */
	manage: orgProcedure("settings", "read").query(async ({ ctx }) => ({
		branding: await publicBranding(ctx.deps.db),
		editable: (await primaryOrganizationId(ctx.deps.db)) === ctx.org.orgId,
	})),

	update: orgProcedure("settings", "update")
		.meta({ rateLimit: { name: "branding.update", max: 30, windowSec: 60 } })
		.input(BrandingSettingsSchema)
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				await assertPrimary(tx, ctx.org.orgId);
				const before = await loadBranding(tx, ctx.org.orgId);
				await saveBranding(tx, ctx.org.orgId, input);
				const changed = (Object.keys(input) as (keyof typeof input)[]).filter(
					(k) => JSON.stringify(before[k]) !== JSON.stringify(input[k]),
				);
				await audit.record(
					ctx,
					{
						action: "branding.update",
						resourceType: "organization",
						resourceId: ctx.org.orgId,
						resourceName: ctx.org.name,
						metadata: { changed },
					},
					tx,
				);
				return { ...input, ...(await assetUrls(tx)) };
			}),
		),

	/**
	 * The file arrives base64 encoded in the request body (256 KiB at most). It is checked and, for an SVG, rewritten
	 * before it is stored; what is stored is what is served.
	 */
	uploadAsset: orgProcedure("settings", "update")
		.meta({ rateLimit: { name: "branding.upload", max: 20, windowSec: 60 } })
		.input(z.object({ kind: Kind, data: z.string().min(1).max(MAX_BASE64_CHARS) }))
		.mutation(({ ctx, input }) => {
			if (!BASE64_RE.test(input.data) || input.data.length % 4 !== 0) {
				throw new AppError("BAD_REQUEST", "The file is not valid base64.");
			}
			const checked = checkBrandingAsset(Buffer.from(input.data, "base64"));
			return ctx.deps.db.transaction(async (tx) => {
				await assertPrimary(tx, ctx.org.orgId);
				const values = {
					contentType: checked.contentType,
					bytes: checked.bytes,
					sizeBytes: checked.bytes.length,
					sha256: checked.sha256,
					updatedAt: new Date(),
				};
				await tx
					.insert(brandingAsset)
					.values({ kind: input.kind, ...values })
					.onConflictDoUpdate({ target: brandingAsset.kind, set: values });
				await audit.record(
					ctx,
					{
						action: "branding.asset_update",
						resourceType: "organization",
						resourceId: ctx.org.orgId,
						resourceName: ctx.org.name,
						metadata: {
							kind: input.kind,
							contentType: checked.contentType,
							sizeBytes: checked.bytes.length,
							sha256: checked.sha256,
						},
					},
					tx,
				);
				return {
					kind: input.kind,
					contentType: checked.contentType,
					sizeBytes: checked.bytes.length,
					...(await assetUrls(tx)),
				};
			});
		}),

	removeAsset: orgProcedure("settings", "update")
		.meta({ rateLimit: { name: "branding.remove", max: 20, windowSec: 60 } })
		.input(z.object({ kind: Kind }))
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				await assertPrimary(tx, ctx.org.orgId);
				const removed = await tx
					.delete(brandingAsset)
					.where(eq(brandingAsset.kind, input.kind))
					.returning();
				if (removed.length > 0) {
					await audit.record(
						ctx,
						{
							action: "branding.asset_delete",
							resourceType: "organization",
							resourceId: ctx.org.orgId,
							resourceName: ctx.org.name,
							metadata: { kind: input.kind },
						},
						tx,
					);
				}
				return assetUrls(tx);
			}),
		),
});
