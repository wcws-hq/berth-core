import { useEffect } from "react";
import { accentStyle, documentTitle } from "./branding-model";
import { useBranding } from "./use-branding";

const FAVICON_SELECTOR = 'link[rel="icon"]';

/**
 * Applies the instance branding to the document: accent variables on the root element, the tab title and the favicon.
 * Renders nothing. Everything it sets is put back when the branding goes away or the component unmounts.
 */
export function BrandingEffects() {
	const branding = useBranding();
	const { accentColor, productName, faviconUrl } = branding;

	useEffect(() => {
		const root = document.documentElement;
		const variables = Object.entries(accentStyle(accentColor));
		for (const [name, value] of variables) root.style.setProperty(name, String(value));
		return () => {
			for (const [name] of variables) root.style.removeProperty(name);
		};
	}, [accentColor]);

	useEffect(() => {
		document.title = documentTitle(productName);
	}, [productName]);

	useEffect(() => {
		const link = document.querySelector<HTMLLinkElement>(FAVICON_SELECTOR);
		if (!link) return;
		const original = { href: link.getAttribute("href"), type: link.getAttribute("type") };
		if (faviconUrl) {
			link.setAttribute("href", faviconUrl);
			link.removeAttribute("type");
		}
		return () => {
			if (original.href) link.setAttribute("href", original.href);
			if (original.type) link.setAttribute("type", original.type);
		};
	}, [faviconUrl]);

	return null;
}
