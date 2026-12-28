/// <reference types="node" />
import { readFileSync } from "node:fs";
import { BUILTIN_ROLE_PERMISSIONS } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { ALL_NAV_ITEMS, NAV_GROUPS } from "@/app/nav";
import { SECTIONS } from "@/features/services/sections/registry";
import { SERVICE_TABS } from "@/features/services/service-tabs";
import { visibleTabs } from "@/features/settings/settings-nav";
import {
	CONFIG_GROUPS,
	SECTION_META,
	SECTION_TONES,
	type SectionKey,
	sectionMeta,
} from "./section-map";

// vitest runs from apps/web
const tokens = readFileSync("src/styles/tokens.css", "utf8");
const keys = Object.keys(SECTION_META) as SectionKey[];

/** oklch(L C H) to linear sRGB, clipped to gamut (Ottosson's matrices). */
function linearSrgb(l: number, c: number, hueDeg: number): [number, number, number] {
	const h = (hueDeg * Math.PI) / 180;
	const a = c * Math.cos(h);
	const b = c * Math.sin(h);
	const lp = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const mp = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const sp = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const clip = (v: number) => Math.min(1, Math.max(0, v));
	return [
		clip(4.0767416621 * lp - 3.3077115913 * mp + 0.2309699292 * sp),
		clip(-1.2684380046 * lp + 2.6097574011 * mp - 0.3413193965 * sp),
		clip(-0.0041960863 * lp - 0.7034186147 * mp + 1.707614701 * sp),
	];
}

const luminance = ([r, g, b]: [number, number, number]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function contrast(a: number, b: number): number {
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Parses `--name: oklch(L C H / A)` out of the tokens stylesheet. */
function oklch(name: string): { l: number; c: number; h: number; alpha: number } {
	const match = new RegExp(
		`${name}:\\s*oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)(?: / ([\\d.]+))?\\)`,
	).exec(tokens);
	if (!match) throw new Error(`token ${name} is missing or not an oklch colour`);
	return {
		l: Number(match[1]),
		c: Number(match[2]),
		h: Number(match[3]),
		alpha: match[4] === undefined ? 1 : Number(match[4]),
	};
}

describe("section map", () => {
	it("gives every section a label, icon, known tone and description", () => {
		for (const id of keys) {
			const meta = sectionMeta(id);
			expect(meta.label, id).not.toBe("");
			expect(meta.description, id).not.toBe("");
			expect(meta.icon, id).toBeTruthy();
			expect(SECTION_TONES, id).toContain(meta.tone);
		}
	});

	it("covers every service tab and every configuration section", () => {
		for (const tab of SERVICE_TABS) expect(keys, tab.id).toContain(tab.id);
		for (const section of SECTIONS) expect(keys, section.id).toContain(section.id);
		for (const id of ["services", "stacks", "secrets", "resources", "cleanup"] as const) {
			expect(keys).toContain(id);
		}
	});

	it("lists every configuration section in exactly one sidebar group", () => {
		const grouped = CONFIG_GROUPS.flatMap((g) => g.sections);
		expect([...grouped].sort()).toEqual(SECTIONS.map((s) => s.id).sort());
		expect(new Set(grouped).size).toBe(grouped.length);
	});

	it("uses the grouping the sidebar promises", () => {
		expect(CONFIG_GROUPS.map((g) => [g.label, g.sections])).toEqual([
			["Build and run", ["source", "placement", "configFiles"]],
			["Networking", ["ports", "publishedPorts", "domains", "redirects", "basicAuth"]],
			["Runtime", ["environment", "resources", "volumes", "health", "strategy", "scaling"]],
			["Safety", ["security"]],
			["Advanced", ["advanced"]],
		]);
	});

	it("gives every sidebar item and top-level route an entry with the same label", () => {
		for (const item of ALL_NAV_ITEMS) {
			expect(keys, item.id).toContain(item.section);
			const meta = sectionMeta(item.section);
			expect(meta.label, item.id).toBe(item.label);
			expect(meta.icon, item.id).toBeTruthy();
			expect(SECTION_TONES, item.id).toContain(meta.tone);
		}
		for (const group of NAV_GROUPS) expect(SECTION_TONES, group.label).toContain(group.tone);
	});

	it("covers every settings sub-page and backups tab", () => {
		const everything = new Set(BUILTIN_ROLE_PERMISSIONS.owner);
		for (const tab of visibleTabs(everything)) expect(keys, tab.id).toContain(tab.section);
		for (const id of ["destinations", "encryptionKey", "backups", "schedules"] as const) {
			expect(keys).toContain(id);
		}
	});

	it("keeps tab ids unique", () => {
		const ids = SERVICE_TABS.map((t) => t.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe("section tokens", () => {
	it.each(SECTION_TONES)("defines the %s palette and its tone scope", (tone) => {
		for (const suffix of ["", "-bg", "-line", "-fg"]) {
			expect(tokens, `--sec-${tone}${suffix}`).toContain(`--sec-${tone}${suffix}:`);
		}
		expect(tokens).toContain(`[data-tone="${tone}"]`);
	});

	it.each(SECTION_TONES)("%s reads at least AA on black, also on its own tint", (tone) => {
		const fg = oklch(`--sec-${tone}-fg`);
		const base = oklch(`--sec-${tone}`);
		const bg = oklch(`--sec-${tone}-bg`);
		const fgRgb = linearSrgb(fg.l, fg.c, fg.h);
		const baseLum = luminance(linearSrgb(base.l, base.c, base.h));
		const tintLum = bg.alpha * luminance(linearSrgb(bg.l, bg.c, bg.h));
		// text on black, text on the tinted background, and the icon colour (3:1 for graphics)
		expect(contrast(luminance(fgRgb), 0), `${tone} fg on black`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(luminance(fgRgb), tintLum), `${tone} fg on tint`).toBeGreaterThanOrEqual(4.5);
		expect(contrast(baseLum, tintLum), `${tone} icon on tint`).toBeGreaterThanOrEqual(3);
	});

	it("exposes the generic variables to Tailwind", () => {
		for (const name of ["sec", "sec-bg", "sec-line", "sec-fg"]) {
			expect(tokens).toContain(`--color-${name}: var(--${name});`);
		}
	});
});
