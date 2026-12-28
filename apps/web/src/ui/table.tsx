import { CaretDown, CaretUp } from "@phosphor-icons/react";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import { Skeleton } from "./skeleton";

/** Dense table: 36px rows, sticky header, numerics right-aligned in mono. */
export function Table({
	className,
	containerClassName,
	...props
}: ComponentProps<"table"> & { containerClassName?: string }) {
	return (
		<div className={cn("relative w-full overflow-auto rounded-lg border", containerClassName)}>
			<table className={cn("w-full border-collapse text-[13px]", className)} {...props} />
		</div>
	);
}

export function TableHeader({ className, ...props }: ComponentProps<"thead">) {
	return <thead className={cn("sticky top-0 z-[1] bg-surface-1", className)} {...props} />;
}

export function TableBody({ className, ...props }: ComponentProps<"tbody">) {
	return <tbody className={cn("divide-y divide-line-faint", className)} {...props} />;
}

export function TableRow({
	className,
	interactive,
	...props
}: ComponentProps<"tr"> & { interactive?: boolean }) {
	return (
		<tr
			className={cn(
				"transition-colors",
				interactive && "cursor-pointer hover:bg-white/[0.035] focus-visible:bg-white/[0.05]",
				className,
			)}
			{...props}
		/>
	);
}

export interface TableHeadProps extends ComponentProps<"th"> {
	numeric?: boolean;
	sort?: "asc" | "desc" | false;
	onSort?: () => void;
}

export function TableHead({
	className,
	numeric,
	sort,
	onSort,
	children,
	...props
}: TableHeadProps) {
	const ariaSort =
		sort === "asc" ? "ascending" : sort === "desc" ? "descending" : onSort ? "none" : undefined;
	return (
		<th
			scope="col"
			aria-sort={ariaSort}
			className={cn(
				"h-8 border-b px-3 text-left align-middle text-[11px] font-medium tracking-wide text-faint uppercase",
				numeric && "text-right",
				className,
			)}
			{...props}
		>
			{onSort ? (
				<button
					type="button"
					onClick={onSort}
					className={cn(
						"inline-flex items-center gap-1 uppercase transition-colors hover:text-fg focus-ring rounded-xs",
						sort && "text-fg",
						numeric && "flex-row-reverse",
					)}
				>
					{children}
					{sort === "asc" ? <CaretUp weight="bold" className="size-3" /> : null}
					{sort === "desc" ? <CaretDown weight="bold" className="size-3" /> : null}
				</button>
			) : (
				children
			)}
		</th>
	);
}

export function TableCell({
	className,
	numeric,
	mono,
	...props
}: ComponentProps<"td"> & { numeric?: boolean; mono?: boolean }) {
	return (
		<td
			className={cn(
				"h-9 px-3 align-middle text-fg",
				numeric && "num text-right",
				mono && "num",
				className,
			)}
			{...props}
		/>
	);
}

export function TableSkeleton({ rows = 5, columns = 4 }: { rows?: number; columns?: number }) {
	return (
		<Table aria-busy="true" aria-label="Loading">
			<TableBody>
				{Array.from({ length: rows }, (_, r) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: skeleton rows have no identity
					<TableRow key={`r${r}`}>
						{Array.from({ length: columns }, (_, c) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: skeleton cells have no identity
							<TableCell key={`c${c}`}>
								<Skeleton className={cn("h-3.5", c === 0 ? "w-40" : "w-20")} />
							</TableCell>
						))}
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}
