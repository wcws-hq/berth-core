import { Info, Lightbulb, Warning } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { SectionTone } from "@/ui/section-map";
import type { CalloutKind } from "./callouts";

const KINDS = {
	tip: { label: "Tip", icon: Lightbulb, tone: "overview" },
	note: { label: "Note", icon: Info, tone: "configuration" },
	warning: { label: "Warning", icon: Warning, tone: "environment" },
} as const satisfies Record<CalloutKind, { label: string; icon: unknown; tone: SectionTone }>;

export const isCalloutKind = (value: unknown): value is CalloutKind =>
	typeof value === "string" && value in KINDS;

/** A highlighted aside in a guide. The label is plain text, so colour is never the only signal. */
export function HelpCallout({ kind, children }: { kind: CalloutKind; children: ReactNode }) {
	const { label, icon: IconComponent, tone } = KINDS[kind];
	return (
		<div
			role="note"
			data-tone={tone}
			data-callout={kind}
			aria-label={label}
			className="my-5 rounded-lg border border-sec-line/60 border-l-2 border-l-sec bg-sec-bg px-4 py-3"
		>
			<p className="mb-1 flex items-center gap-1.5 text-xs font-medium tracking-wide text-sec-fg uppercase">
				<IconComponent aria-hidden weight="duotone" className="size-4" />
				{label}
			</p>
			<div className="text-[14px] leading-relaxed text-fg/85 [&>p]:my-0 [&>p+p]:mt-2">
				{children}
			</div>
		</div>
	);
}
