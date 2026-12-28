import { useEffect, useMemo, useState } from "react";
import { useBranding } from "@/features/branding/use-branding";
import type { Guide } from "./guide-library";
import type * as GuideSource from "./use-guide-library";

const NONE: readonly Guide[] = [];

/**
 * The guides for the command palette. The guide text is large, so it is fetched as its own chunk
 * the first time the palette opens instead of with every page of the app.
 */
export function usePaletteGuides(paletteOpen: boolean): readonly Guide[] {
	const { productName } = useBranding();
	const [source, setSource] = useState<typeof GuideSource | null>(null);

	useEffect(() => {
		if (!paletteOpen || source !== null) return;
		let live = true;
		// Code splitting: the module is known, but it must not be part of the main bundle.
		import("./use-guide-library")
			.then((loaded) => {
				if (live) setSource(loaded);
			})
			// the palette just has no guide entries; opening it again retries
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [paletteOpen, source]);

	return useMemo(() => source?.libraryFor(productName).guides ?? NONE, [source, productName]);
}
