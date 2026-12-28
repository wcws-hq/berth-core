import { cn } from "@/lib/cn";

/** Shimmer is a translated gradient, so it stays on the compositor. */
export function Skeleton({ className }: { className?: string }) {
	return (
		<span
			aria-hidden
			className={cn("relative block overflow-hidden rounded-md bg-surface-2", className)}
		>
			<span className="absolute inset-0 animate-shimmer bg-gradient-to-r from-transparent via-white/[0.05] to-transparent" />
		</span>
	);
}
