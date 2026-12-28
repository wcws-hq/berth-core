import { ArrowUpRight, MagnifyingGlass, Package } from "@phosphor-icons/react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { SpotlightTile } from "@/ui/spotlight-tile";
import { TemplateLogo } from "./TemplateLogo";
import { filterTemplates, tagCounts } from "./template-model";
import { useTemplateCatalog } from "./use-catalog";

function TagChip({
	label,
	count,
	active,
	onClick,
}: {
	label: string;
	count?: number;
	active: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			aria-pressed={active}
			onClick={onClick}
			className={cn(
				"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors focus-ring",
				active
					? "border-accent-line bg-accent-soft text-accent"
					: "border-line-strong text-muted hover:bg-white/[0.04] hover:text-fg",
			)}
		>
			{label}
			{count === undefined ? null : <span className="num text-[10.5px] opacity-70">{count}</span>}
		</button>
	);
}

function CatalogGrid() {
	const [params, setParams] = useSearchParams();
	const query = params.get("q") ?? "";
	const tag = params.get("tag");
	const catalog = useTemplateCatalog();

	const tags = useMemo(() => tagCounts(catalog.items, 12), [catalog.items]);
	const shown = useMemo(
		() => filterTemplates(catalog.items, query, tag),
		[catalog.items, query, tag],
	);

	function patch(next: { q?: string; tag?: string | null }) {
		setParams(
			(prev) => {
				const merged = new URLSearchParams(prev);
				if (next.q !== undefined) {
					if (next.q === "") merged.delete("q");
					else merged.set("q", next.q);
				}
				if (next.tag !== undefined) {
					if (next.tag === null) merged.delete("tag");
					else merged.set("tag", next.tag);
				}
				return merged;
			},
			{ replace: true },
		);
	}

	if (catalog.isError) {
		return (
			<ErrorState
				title="Could not load the template catalog"
				error={catalog.error}
				onRetry={() => void catalog.refetch()}
				retrying={catalog.isFetching}
			/>
		);
	}
	if (catalog.isPending) {
		return (
			<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" aria-busy="true">
				{["a", "b", "c", "d", "e", "f", "g", "h"].map((k) => (
					<Skeleton key={k} className="h-36" />
				))}
			</div>
		);
	}
	if (catalog.items.length === 0) {
		return (
			<EmptyState
				icon={Package}
				tone="metrics"
				title="No templates in this build"
				description="The one-click catalog ships inside the control plane. This build has none vendored, so there is nothing to deploy from here."
			/>
		);
	}

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-col gap-3">
				<Input
					aria-label="Search templates"
					placeholder="Search by name, tag or description"
					leading={<MagnifyingGlass aria-hidden className="size-4" />}
					value={query}
					onChange={(e) => patch({ q: e.target.value })}
					wrapperClassName="max-w-md"
				/>
				<div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:px-0">
					<TagChip label="All" active={tag === null} onClick={() => patch({ tag: null })} />
					{tags.map((t) => (
						<TagChip
							key={t.tag}
							label={t.tag}
							count={t.count}
							active={tag === t.tag}
							onClick={() => patch({ tag: tag === t.tag ? null : t.tag })}
						/>
					))}
				</div>
			</div>
			{shown.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={MagnifyingGlass}
					tone="metrics"
					title="No template matches"
					description="Search looks at names, ids, descriptions and tags."
					actions={
						<Button variant="outline" onClick={() => setParams({}, { replace: true })}>
							Clear filters
						</Button>
					}
				/>
			) : (
				<>
					<p className="num text-xs text-faint">
						{shown.length} of {catalog.items.length} templates
					</p>
					<ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
						{shown.map((t) => (
							<li key={t.id}>
								<Link
									to={`/templates/${encodeURIComponent(t.id)}`}
									className="group block h-full rounded-lg focus-ring"
								>
									<SpotlightTile className="flex h-full min-h-36 flex-col gap-3">
										<div className="flex items-start justify-between gap-3">
											<TemplateLogo name={t.name} logo={t.logo} />
											<ArrowUpRight
												aria-hidden
												className="size-4 shrink-0 text-faint transition-[transform,color] duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-accent"
											/>
										</div>
										<div className="min-w-0">
											<h2 className="flex items-baseline gap-2 text-[15px] font-medium tracking-tight text-fg">
												<span className="truncate">{t.name}</span>
												<span className="num shrink-0 text-[11px] font-normal text-faint">
													{t.version}
												</span>
											</h2>
											<p className="mt-1 line-clamp-2 text-[13px] leading-relaxed text-muted">
												{t.description}
											</p>
										</div>
										<div className="mt-auto flex flex-wrap gap-1.5 pt-1">
											{t.tags
												.filter((x) => x !== "self-hosted")
												.slice(0, 3)
												.map((x) => (
													<Badge key={x} size="sm">
														{x}
													</Badge>
												))}
										</div>
									</SpotlightTile>
								</Link>
							</li>
						))}
					</ul>
				</>
			)}
		</div>
	);
}

export function TemplatesPage() {
	return (
		<RequirePermission permission="template:read">
			<div className="mx-auto w-full max-w-[1400px]">
				<SectionHeader id="templates" level={1} />
				<div className="mt-6">
					<CatalogGrid />
				</div>
			</div>
		</RequirePermission>
	);
}
