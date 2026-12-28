import { Tag } from "@phosphor-icons/react";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { TagChip } from "./TagChip";
import { sortTags, type TagLike, toggleId } from "./tag-model";

/** Multi select over the organization's tags. A project matches when it carries any selected tag. */
export function TagFilter({
	tags,
	selected,
	onChange,
}: {
	tags: readonly TagLike[];
	selected: readonly string[];
	onChange: (ids: string[]) => void;
}) {
	const sorted = sortTags(tags);
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					variant="outline"
					leadingIcon={<Tag className="size-4" />}
					aria-label={
						selected.length > 0 ? `Filter by tags, ${selected.length} selected` : "Filter by tags"
					}
					className={cn(selected.length > 0 && "border-accent-line text-accent")}
				>
					Tags
					{selected.length > 0 ? <span className="num text-xs">{selected.length}</span> : null}
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-64 p-1.5">
				{sorted.length === 0 ? (
					<p className="px-2 py-3 text-xs text-muted">
						No tags yet. Create one from a project or with Manage tags.
					</p>
				) : (
					<ul className="max-h-64 overflow-y-auto" aria-label="Tags">
						{sorted.map((t) => {
							const id = `tag-filter-${t.id}`;
							return (
								<li key={t.id}>
									<label
										htmlFor={id}
										className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-white/[0.06]"
									>
										<Checkbox
											id={id}
											checked={selected.includes(t.id)}
											onCheckedChange={() => onChange(toggleId(selected, t.id))}
										/>
										<TagChip tag={t} />
									</label>
								</li>
							);
						})}
					</ul>
				)}
				{selected.length > 0 ? (
					<div className="mt-1 border-t border-line pt-1.5">
						<Button variant="ghost" size="sm" className="w-full" onClick={() => onChange([])}>
							Clear filter
						</Button>
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
