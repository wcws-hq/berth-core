import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Section({
	id,
	title,
	description,
	children,
}: {
	id: string;
	title: string;
	description?: string;
	children: ReactNode;
}) {
	return (
		<section
			id={id}
			aria-labelledby={`${id}-h`}
			className="scroll-mt-20 border-t py-10 first:border-t-0 first:pt-0"
		>
			<h2 id={`${id}-h`} className="text-lg font-semibold tracking-tight text-fg">
				{title}
			</h2>
			{description ? (
				<p className="mt-1 max-w-[62ch] text-[13px] text-muted">{description}</p>
			) : null}
			<div className="mt-6 space-y-8">{children}</div>
		</section>
	);
}

export function Demo({
	label,
	children,
	className,
}: {
	label: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<div>
			<p className="eyebrow mb-3">{label}</p>
			<div className={cn("flex flex-wrap items-center gap-3", className)}>{children}</div>
		</div>
	);
}
