import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";
import { type SectionKey, sectionMeta } from "./section-map";

const chip = cva("grid shrink-0 place-items-center border border-sec-line/60 bg-sec-bg text-sec", {
	variants: {
		size: {
			xs: "size-5 rounded-[5px] [&_svg]:size-3",
			sm: "size-6 rounded-md [&_svg]:size-3.5",
			md: "size-8 rounded-lg [&_svg]:size-4",
			lg: "size-9 rounded-lg [&_svg]:size-[18px]",
		},
	},
	defaultVariants: { size: "md" },
});

export interface SectionChipProps extends VariantProps<typeof chip> {
	id: SectionKey;
	className?: string;
}

/** The coloured icon tile of a section. Decorative: the label next to it carries the meaning. */
export function SectionChip({ id, size, className }: SectionChipProps) {
	const { icon: IconComponent, tone } = sectionMeta(id);
	return (
		<span aria-hidden data-tone={tone} className={cn(chip({ size }), className)}>
			<IconComponent weight="duotone" />
		</span>
	);
}
