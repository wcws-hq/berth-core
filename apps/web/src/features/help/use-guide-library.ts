import { useMemo } from "react";
import { useBranding } from "@/features/branding/use-branding";
import { buildLibrary, type GuideLibrary } from "./guide-library";

/**
 * Every guide under docs/help, bundled as raw text at build time. A new guide is picked up by the
 * next build or dev reload; nothing is fetched at run time.
 */
const GUIDE_FILES = import.meta.glob<string>("../../../../../docs/help/**/*.md", {
	query: "?raw",
	import: "default",
	eager: true,
});

const cache = new Map<string, GuideLibrary>();

/** The library for one product name. Built once per name, because {{app}} is substituted in the text. */
export function libraryFor(productName: string): GuideLibrary {
	const cached = cache.get(productName);
	if (cached) return cached;
	const built = buildLibrary(GUIDE_FILES, productName);
	cache.set(productName, built);
	return built;
}

/** The guides with `{{app}}` replaced by the configured product name (branding), or the built-in one. */
export function useGuideLibrary(): GuideLibrary {
	const { productName } = useBranding();
	return useMemo(() => libraryFor(productName), [productName]);
}
