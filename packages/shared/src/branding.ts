import { z } from "zod";

/** Largest logo or favicon, in bytes of the file as uploaded. */
export const BRANDING_ASSET_MAX_BYTES = 256 * 1024;
export const BRANDING_ASSET_KINDS = ["logo", "favicon"] as const;
export type BrandingAssetKind = (typeof BRANDING_ASSET_KINDS)[number];
export const BRANDING_ASSET_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/svg+xml",
] as const;
export type BrandingAssetType = (typeof BRANDING_ASSET_TYPES)[number];
export const MAX_FOOTER_LINKS = 5;

/** The canvas the console is drawn on. An accent has to be readable as text on it. */
export const BRANDING_CANVAS = "#000000";
/** WCAG AA for normal text. Anything lower falls back to the built-in accent. */
export const MIN_ACCENT_CONTRAST = 4.5;

type Rgb = readonly [number, number, number];

/** `#rgb` or `#rrggbb` (any case, the `#` required) as lowercase `#rrggbb`; null for anything else. */
export function normalizeHexColor(input: string): string | null {
	const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
	const digits = match?.[1];
	if (digits === undefined) return null;
	const full =
		digits.length === 3
			? digits
					.split("")
					.map((c) => c + c)
					.join("")
			: digits;
	return `#${full.toLowerCase()}`;
}

function toRgb(hex: string): Rgb {
	const n = Number.parseInt(hex.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** WCAG relative luminance of a normalized `#rrggbb`. */
export function relativeLuminance(hex: string): number {
	const [r, g, b] = toRgb(hex).map((channel) => {
		const c = channel / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/** WCAG contrast ratio (1 to 21) between two normalized `#rrggbb` colours. */
export function contrastRatio(a: string, b: string): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Whether a normalized accent can be used: readable as text on the canvas. */
export function accentIsUsable(hex: string): boolean {
	return contrastRatio(hex, BRANDING_CANVAS) >= MIN_ACCENT_CONTRAST;
}

const mixWithWhite = (hex: string, amount: number): string => {
	const [r, g, b] = toRgb(hex).map((c) => Math.round(c + (255 - c) * amount));
	return `#${[r, g, b].map((c) => (c ?? 0).toString(16).padStart(2, "0")).join("")}`;
};

/**
 * The CSS variables an accent drives (`--accent`, `--accent-strong`, `--accent-fg`, `--accent-soft`, `--accent-line`,
 * `--ring`), or null when the colour is not a valid hex or is too dark to read on the canvas, in which case the
 * built-in accent stays. Text on the accent is black, which has the same contrast with it as the canvas has.
 */
export function accentVariables(input: string | null | undefined): Record<string, string> | null {
	if (!input) return null;
	const hex = normalizeHexColor(input);
	if (!hex || !accentIsUsable(hex)) return null;
	const [r, g, b] = toRgb(hex);
	const alpha = (a: number) => `rgb(${r} ${g} ${b} / ${a})`;
	return {
		"--accent": hex,
		"--accent-strong": mixWithWhite(hex, 0.18),
		"--accent-fg": BRANDING_CANVAS,
		"--accent-soft": alpha(0.12),
		"--accent-line": alpha(0.4),
		"--ring": alpha(0.9),
	};
}

const PRODUCT_NAME_RE = /^[^\p{Cc}\p{Cf}<>]{1,40}$/u;
const noControls = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.regex(/^[^\p{Cc}\p{Cf}<>]*$/u, "must not contain control characters or angle brackets");

export const FooterLinkSchema = z.object({
	label: noControls(40).pipe(z.string().min(1)),
	url: z
		.string()
		.trim()
		.max(512)
		.refine((u) => {
			try {
				const url = new URL(u);
				return url.protocol === "https:" && url.username === "" && url.password === "";
			} catch {
				return false;
			}
		}, "must be an https URL without credentials"),
});
export type FooterLink = z.infer<typeof FooterLinkSchema>;

export const BrandingSettingsSchema = z.object({
	productName: z
		.string()
		.trim()
		.regex(PRODUCT_NAME_RE, "1 to 40 characters, no control characters or angle brackets"),
	/** `#rrggbb` after normalization; null keeps the built-in accent. */
	accentColor: z
		.string()
		.nullable()
		.transform((v, ctx) => {
			if (v === null || v.trim() === "") return null;
			const hex = normalizeHexColor(v);
			if (!hex) {
				ctx.addIssue({ code: "custom", message: "must be a hex colour such as #3ddc97" });
				return z.NEVER;
			}
			if (!accentIsUsable(hex)) {
				ctx.addIssue({
					code: "custom",
					message: `is too dark to read on the black console (contrast ${contrastRatio(hex, BRANDING_CANVAS).toFixed(1)}:1, needs at least ${MIN_ACCENT_CONTRAST}:1)`,
				});
				return z.NEVER;
			}
			return hex;
		}),
	loginHeadline: noControls(120).nullable(),
	loginSubtitle: noControls(240).nullable(),
	footerLinks: z.array(FooterLinkSchema).max(MAX_FOOTER_LINKS),
	hidePoweredBy: z.boolean(),
});
export type BrandingSettings = z.infer<typeof BrandingSettingsSchema>;

export const DEFAULT_PRODUCT_NAME = "Berth";

export const DEFAULT_BRANDING: BrandingSettings = {
	productName: DEFAULT_PRODUCT_NAME,
	accentColor: null,
	loginHeadline: null,
	loginSubtitle: null,
	footerLinks: [],
	hidePoweredBy: false,
};

/** What anyone can read before signing in. No secrets, nothing that identifies a person. */
export type PublicBranding = BrandingSettings & {
	/** Same-origin URL of the uploaded logo (versioned), or null for the built-in mark. */
	logoUrl: string | null;
	faviconUrl: string | null;
};
