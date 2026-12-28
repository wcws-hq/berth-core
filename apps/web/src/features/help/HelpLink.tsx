import { BookOpenText } from "@phosphor-icons/react";
import { cn } from "@/lib/cn";
import { type SectionKey, sectionMeta } from "@/ui/section-map";
import { helpRouteFor } from "./help-links";

export interface HelpLinkProps {
	/** The section the page belongs to; the guide comes from `help-links.ts`. */
	topic: SectionKey;
	className?: string;
}

/**
 * A small "Guide" link that opens the matching help article in a new tab, so a form in progress
 * is never lost. Renders nothing for a topic without a guide. A plain anchor on purpose: it needs
 * no router or data, so it can sit in any header.
 */
export function HelpLink({ topic, className }: HelpLinkProps) {
	const href = helpRouteFor(topic);
	if (href === undefined) return null;
	const label = sectionMeta(topic).label;
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener"
			aria-label={`Open the ${label} guide in a new tab`}
			className={cn(
				"inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted transition-colors",
				"hover:bg-white/[0.06] hover:text-fg focus-ring",
				className,
			)}
		>
			<BookOpenText aria-hidden className="size-3.5 shrink-0" />
			Guide
		</a>
	);
}
