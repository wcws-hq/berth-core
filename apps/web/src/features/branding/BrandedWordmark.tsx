import { DEFAULT_PRODUCT_NAME } from "@wcws/shared";
import { cn } from "@/lib/cn";
import { LogoMark, Wordmark } from "@/ui/wordmark";
import { useBranding } from "./use-branding";

/** The logo and name of the instance: the uploaded image and product name, or the built-in mark. */
export function BrandedWordmark({ className, compact }: { className?: string; compact?: boolean }) {
	const { logoUrl, productName } = useBranding();
	if (!logoUrl && productName === DEFAULT_PRODUCT_NAME) {
		return <Wordmark className={className} compact={compact} />;
	}
	return (
		<span className={cn("inline-flex items-center gap-2.5", className)}>
			{logoUrl ? (
				<img
					src={logoUrl}
					alt=""
					aria-hidden
					className="size-6 shrink-0 rounded-md object-contain"
					decoding="async"
				/>
			) : (
				<LogoMark />
			)}
			{compact ? (
				<span className="sr-only">{productName}</span>
			) : (
				<span className="max-w-[12rem] truncate text-[14px] font-semibold tracking-tight text-fg">
					{productName}
				</span>
			)}
		</span>
	);
}
