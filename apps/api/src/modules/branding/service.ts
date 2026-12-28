import { brandingAsset, type DbOrTx, instanceSetting, organization } from "@wcws/db";
import {
	accentIsUsable,
	BRANDING_ASSET_KINDS,
	type BrandingAssetKind,
	type BrandingSettings,
	BrandingSettingsSchema,
	DEFAULT_BRANDING,
	type PublicBranding,
} from "@wcws/shared";
import { and, asc, eq, sql } from "drizzle-orm";

const BRANDING_KEY = "org.branding";

export const BRANDING_ASSET_PATH = "/api/branding";

/**
 * Branding is one per instance and belongs to the instance's first organization (the one setup created). The login page
 * has to show it before anyone is signed in, and a second organization must not be able to change what everyone sees.
 */
export async function primaryOrganizationId(db: DbOrTx): Promise<string | null> {
	const row = (
		await db
			.select({ id: organization.id })
			.from(organization)
			.orderBy(asc(organization.createdAt), asc(organization.id))
			.limit(1)
	)[0];
	return row?.id ?? null;
}

/** Stored settings, or the defaults. A stored accent that is no longer usable is dropped, never rendered. */
export async function loadBranding(
	db: DbOrTx,
	organizationId: string | null,
): Promise<BrandingSettings> {
	if (organizationId === null) return DEFAULT_BRANDING;
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, organizationId),
					eq(instanceSetting.key, BRANDING_KEY),
				),
			)
			.limit(1)
	)[0];
	const parsed = BrandingSettingsSchema.safeParse(row?.value ?? DEFAULT_BRANDING);
	if (!parsed.success) return DEFAULT_BRANDING;
	const { accentColor } = parsed.data;
	return accentColor !== null && !accentIsUsable(accentColor)
		? { ...parsed.data, accentColor: null }
		: parsed.data;
}

export async function saveBranding(
	db: DbOrTx,
	organizationId: string,
	settings: BrandingSettings,
): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId, key: BRANDING_KEY, value: settings })
		.onConflictDoUpdate({
			target: [instanceSetting.organizationId, instanceSetting.key],
			targetWhere: sql`organization_id is not null`,
			set: { value: settings, updatedAt: new Date() },
		});
}

/** Same-origin URLs of the uploaded assets, versioned by content hash so a change is picked up at once. */
export async function assetUrls(
	db: DbOrTx,
): Promise<{ logoUrl: string | null; faviconUrl: string | null }> {
	const rows = await db
		.select({ kind: brandingAsset.kind, sha256: brandingAsset.sha256 })
		.from(brandingAsset);
	const url = (kind: BrandingAssetKind): string | null => {
		const row = rows.find((r) => r.kind === kind);
		return row ? `${BRANDING_ASSET_PATH}/${kind}?v=${row.sha256.slice(0, 16)}` : null;
	};
	return { logoUrl: url("logo"), faviconUrl: url("favicon") };
}

export async function publicBranding(db: DbOrTx): Promise<PublicBranding> {
	const settings = await loadBranding(db, await primaryOrganizationId(db));
	return { ...settings, ...(await assetUrls(db)) };
}

export const isAssetKind = (value: string): value is BrandingAssetKind =>
	(BRANDING_ASSET_KINDS as readonly string[]).includes(value);
