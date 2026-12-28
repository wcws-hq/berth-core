import {
	accentIsUsable,
	accentVariables,
	BRANDING_CANVAS,
	type BrandingSettings,
	BrandingSettingsSchema,
	contrastRatio,
	DEFAULT_PRODUCT_NAME,
	MAX_FOOTER_LINKS,
	MIN_ACCENT_CONTRAST,
	normalizeHexColor,
	type PublicBranding,
} from "@wcws/shared";
import type { CSSProperties } from "react";

/** What the form edits: every field as text, footer links as rows. */
export interface BrandingDraft {
	productName: string;
	accentColor: string;
	loginHeadline: string;
	loginSubtitle: string;
	footerLinks: { label: string; url: string }[];
	hidePoweredBy: boolean;
}

type BrandingField =
	| "productName"
	| "accentColor"
	| "loginHeadline"
	| "loginSubtitle"
	| "footerLinks"
	| `footerLinks.${number}.label`
	| `footerLinks.${number}.url`;

export type BrandingErrors = Partial<Record<BrandingField, string>>;

export const BUILT_IN_BRANDING: PublicBranding = {
	productName: DEFAULT_PRODUCT_NAME,
	accentColor: null,
	loginHeadline: null,
	loginSubtitle: null,
	footerLinks: [],
	hidePoweredBy: false,
	logoUrl: null,
	faviconUrl: null,
};

export function draftFromBranding(b: PublicBranding): BrandingDraft {
	return {
		productName: b.productName,
		accentColor: b.accentColor ?? "",
		loginHeadline: b.loginHeadline ?? "",
		loginSubtitle: b.loginSubtitle ?? "",
		footerLinks: b.footerLinks.map((l) => ({ ...l })),
		hidePoweredBy: b.hidePoweredBy,
	};
}

const blankToNull = (text: string): string | null => (text.trim() === "" ? null : text);

export type BrandingParse =
	| { ok: true; value: BrandingSettings }
	| { ok: false; errors: BrandingErrors };

/** The same schema the API applies, so a value the form accepts is a value the server accepts. */
export function parseBrandingDraft(draft: BrandingDraft): BrandingParse {
	const parsed = BrandingSettingsSchema.safeParse({
		productName: draft.productName,
		accentColor: blankToNull(draft.accentColor),
		loginHeadline: blankToNull(draft.loginHeadline),
		loginSubtitle: blankToNull(draft.loginSubtitle),
		footerLinks: draft.footerLinks,
		hidePoweredBy: draft.hidePoweredBy,
	});
	if (parsed.success) return { ok: true, value: parsed.data };
	const errors: BrandingErrors = {};
	for (const issue of parsed.error.issues) {
		const path = issue.path.join(".") as BrandingField;
		if (errors[path] === undefined) errors[path] = issue.message;
	}
	return { ok: false, errors };
}

export function draftsEqual(a: BrandingDraft, b: BrandingDraft): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export type AccentState =
	| { state: "empty" }
	| { state: "invalid" }
	| { state: "low-contrast"; ratio: number }
	| { state: "ok"; hex: string; ratio: number };

/** What to tell the person typing an accent colour, using the same contrast rule as the API. */
export function accentState(input: string): AccentState {
	if (input.trim() === "") return { state: "empty" };
	const hex = normalizeHexColor(input);
	if (!hex) return { state: "invalid" };
	const ratio = contrastRatio(hex, BRANDING_CANVAS);
	return accentIsUsable(hex) ? { state: "ok", hex, ratio } : { state: "low-contrast", ratio };
}

export const accentRequirement = `at least ${MIN_ACCENT_CONTRAST}:1 against the black console`;

/** CSS variables for an accent, or none: an unusable or missing accent leaves the built-in one in place. */
export function accentStyle(accent: string | null | undefined): CSSProperties {
	return (accentVariables(accent) ?? {}) as CSSProperties;
}

/** The accent a draft would apply, for the live preview. */
export function previewStyle(draft: BrandingDraft): CSSProperties {
	return accentStyle(draft.accentColor);
}

export const documentTitle = (productName: string): string =>
	productName.trim() || DEFAULT_PRODUCT_NAME;

export const canAddFooterLink = (links: readonly unknown[]): boolean =>
	links.length < MAX_FOOTER_LINKS;

/** Footer links that are safe to render as anchors: the API only stores https URLs, and this re-checks. */
export function safeFooterLinks(links: readonly { label: string; url: string }[]) {
	return links.filter((l) => {
		try {
			return new URL(l.url).protocol === "https:";
		} catch {
			return false;
		}
	});
}

/** Whether the "Powered by" line shows. */
export const showPoweredBy = (b: Pick<PublicBranding, "hidePoweredBy">): boolean =>
	!b.hidePoweredBy;

export const ASSET_ACCEPT = "image/png,image/jpeg,image/webp,image/svg+xml,.svg";
const MAX_ASSET_BYTES = 256 * 1024;

export type AssetCheck = { ok: true } | { ok: false; message: string };

/** The cheap checks before a file is read: size and a plausible type. The API checks the content. */
export function checkAssetFile(file: { size: number; type: string; name: string }): AssetCheck {
	if (file.size === 0) return { ok: false, message: "The file is empty." };
	if (file.size > MAX_ASSET_BYTES) {
		return { ok: false, message: `The file is larger than ${MAX_ASSET_BYTES / 1024} KiB.` };
	}
	const known =
		/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type) ||
		/\.(png|jpe?g|webp|svg)$/i.test(file.name);
	return known ? { ok: true } : { ok: false, message: "Use a PNG, JPEG, WebP or SVG image." };
}

/** Base64 of the file bytes without a data URL prefix, as `branding.uploadAsset` takes it. */
export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}
