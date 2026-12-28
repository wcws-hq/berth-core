import { cn } from "@/lib/cn";
import { monogram } from "./template-model";

const SIZES = {
	md: "size-10 rounded-lg text-[13px]",
	lg: "size-14 rounded-xl text-base",
} as const;

/** The upstream logo when there is one, otherwise a monogram in the house palette. */
export function TemplateLogo({
	name,
	logo,
	size = "md",
	className,
}: {
	name: string;
	logo: string | null;
	size?: keyof typeof SIZES;
	className?: string;
}) {
	return (
		<span
			aria-hidden
			className={cn(
				"grid shrink-0 place-items-center overflow-hidden border border-line-strong bg-surface-2",
				SIZES[size],
				className,
			)}
		>
			{logo ? (
				<img src={logo} alt="" className="size-[70%] object-contain" loading="lazy" />
			) : (
				<span className="num font-medium tracking-tight text-accent">{monogram(name)}</span>
			)}
		</span>
	);
}
