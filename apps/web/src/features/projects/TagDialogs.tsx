import { PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MAX_TAGS_PER_PROJECT, TAG_COLORS, type TagColor } from "@wcws/shared";
import { useId, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { ConfirmDialog, Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { TagChip, TagSwatch } from "./TagChip";
import {
	sameSelection,
	sortTags,
	suggestColor,
	type TagLike,
	tagNameError,
	toggleId,
} from "./tag-model";

/** The org-wide tag list: at most 200 tags per organization, so one request holds all of them. */
function useTags() {
	const trpc = useTRPC();
	return useQuery(trpc.tag.list.queryOptions({ limit: 200 }));
}

function PalettePicker({
	value,
	onChange,
}: {
	value: TagColor;
	onChange: (color: TagColor) => void;
}) {
	const group = useId();
	return (
		<fieldset className="flex flex-wrap gap-1.5">
			<legend className="sr-only">Colour</legend>
			{TAG_COLORS.map((c) => (
				<label
					key={c}
					title={c}
					className={cn(
						"grid size-6 cursor-pointer place-items-center rounded-full border transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/60",
						value === c ? "border-fg" : "border-transparent hover:border-line-strong",
					)}
				>
					<input
						type="radio"
						name={group}
						value={c}
						checked={value === c}
						aria-label={c}
						className="sr-only"
						onChange={() => onChange(c)}
					/>
					<TagSwatch color={c} className="size-3.5" />
				</label>
			))}
		</fieldset>
	);
}

/** Name and colour of one tag. Enter in the name field submits, so the surrounding dialog form is untouched. */
function TagFields({
	name,
	color,
	error,
	onName,
	onColor,
	onSubmit,
	autoFocus,
}: {
	name: string;
	color: TagColor;
	error: string | null;
	onName: (name: string) => void;
	onColor: (color: TagColor) => void;
	onSubmit: () => void;
	autoFocus?: boolean;
}) {
	return (
		<div className="flex flex-col gap-3">
			<Field label="Name" error={error}>
				<Input
					value={name}
					autoComplete="off"
					autoFocus={autoFocus}
					placeholder="customer-facing"
					maxLength={32}
					onChange={(e) => onName(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							onSubmit();
						}
					}}
				/>
			</Field>
			<PalettePicker value={color} onChange={onColor} />
		</div>
	);
}

export interface ProjectTagsDialogProps {
	project: { id: string; name: string; tags?: readonly TagLike[] };
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/** Choose the tags of one project (replace semantics) and create new ones on the way. */
export function ProjectTagsDialog(props: ProjectTagsDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <ProjectTagsBody {...props} /> : null}
		</Dialog>
	);
}

function ProjectTagsBody({ project, onOpenChange }: ProjectTagsDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const tags = useTags();
	const initial = useMemo(() => (project.tags ?? []).map((t) => t.id), [project.tags]);
	const [selected, setSelected] = useState<string[]>(initial);
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const [color, setColor] = useState<TagColor | null>(null);
	const [error, setError] = useState<string | null>(null);

	const all: TagLike[] = tags.data?.items ?? [];
	const chosenColor = color ?? suggestColor(all);
	const full = selected.length >= MAX_TAGS_PER_PROJECT;

	const refresh = () => {
		void queryClient.invalidateQueries(trpc.tag.pathFilter());
		void queryClient.invalidateQueries(trpc.project.pathFilter());
	};
	const create = useMutation(
		trpc.tag.create.mutationOptions({
			onSuccess: (t) => {
				void queryClient.invalidateQueries(trpc.tag.pathFilter());
				setSelected((ids) =>
					toggleId(
						ids.filter((id) => id !== t.id),
						t.id,
						MAX_TAGS_PER_PROJECT,
					),
				);
				setName("");
				setColor(null);
				setCreating(false);
			},
			onError: (e) => setError(apiError(e).message),
		}),
	);
	const save = useMutation(
		trpc.tag.setProjectTags.mutationOptions({
			onSuccess: () => {
				refresh();
				toast.success("Tags updated", { description: project.name });
				onOpenChange(false);
			},
			onError: (e) =>
				toast.error("Could not update the tags", { description: apiError(e).message }),
		}),
	);

	function submitNew() {
		const problem = tagNameError(name, all);
		setError(problem);
		if (!problem) create.mutate({ name: name.trim(), color: chosenColor });
	}

	return (
		<DialogContent
			title="Project tags"
			description={`Tags help you find ${project.name} later. A project can have up to ${MAX_TAGS_PER_PROJECT}.`}
		>
			<div className="flex flex-col gap-4">
				{tags.isPending ? (
					<Skeleton className="h-24 w-full" />
				) : tags.isError ? (
					<p role="alert" className="text-xs text-danger">
						{apiError(tags.error).message}
					</p>
				) : all.length === 0 && !creating ? (
					<p className="text-[13px] text-muted">No tags exist yet. Create the first one below.</p>
				) : (
					<ul className="flex max-h-60 flex-col overflow-y-auto" aria-label="Tags">
						{sortTags(all).map((t) => {
							const id = `project-tag-${t.id}`;
							const on = selected.includes(t.id);
							return (
								<li key={t.id}>
									<label
										htmlFor={id}
										className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-white/[0.05]"
									>
										<Checkbox
											id={id}
											checked={on}
											disabled={!on && full}
											onCheckedChange={() =>
												setSelected((ids) => toggleId(ids, t.id, MAX_TAGS_PER_PROJECT))
											}
										/>
										<TagChip tag={t} />
									</label>
								</li>
							);
						})}
					</ul>
				)}

				{creating ? (
					<div className="rounded-lg border border-line p-3">
						<TagFields
							name={name}
							color={chosenColor}
							error={error}
							autoFocus
							onName={(v) => {
								setName(v);
								setError(null);
							}}
							onColor={setColor}
							onSubmit={submitNew}
						/>
						<div className="mt-3 flex justify-end gap-2">
							<Button variant="ghost" size="sm" onClick={() => setCreating(false)}>
								Cancel
							</Button>
							<Button variant="secondary" size="sm" loading={create.isPending} onClick={submitNew}>
								Add tag
							</Button>
						</div>
					</div>
				) : (
					<Button
						variant="ghost"
						size="sm"
						className="self-start"
						leadingIcon={<Plus className="size-3.5" weight="bold" />}
						onClick={() => setCreating(true)}
					>
						New tag
					</Button>
				)}
			</div>
			<DialogFooter>
				<span className="num mr-auto text-xs text-muted" aria-live="polite">
					{selected.length} of {MAX_TAGS_PER_PROJECT}
				</span>
				<DialogClose asChild>
					<Button variant="ghost">Cancel</Button>
				</DialogClose>
				<Button
					variant="primary"
					loading={save.isPending}
					disabled={sameSelection(selected, initial)}
					onClick={() => save.mutate({ projectId: project.id, tagIds: selected })}
				>
					Save tags
				</Button>
			</DialogFooter>
		</DialogContent>
	);
}

/** Create, rename, recolour and delete the organization's tags. */
export function ManageTagsDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{open ? <ManageTagsBody /> : null}
		</Dialog>
	);
}

function ManageTagsBody() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const tags = useTags();
	const all: (TagLike & { projectCount: number })[] = tags.data?.items ?? [];
	// `new` is the create row, a tag id is that tag's edit row.
	const [editing, setEditing] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [color, setColor] = useState<TagColor>("slate");
	const [error, setError] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<(TagLike & { projectCount: number }) | null>(null);

	const refresh = () => {
		void queryClient.invalidateQueries(trpc.tag.pathFilter());
		void queryClient.invalidateQueries(trpc.project.pathFilter());
	};
	const stop = () => {
		setEditing(null);
		setError(null);
	};
	const create = useMutation(
		trpc.tag.create.mutationOptions({
			onSuccess: () => {
				refresh();
				stop();
			},
			onError: (e) => setError(apiError(e).message),
		}),
	);
	const update = useMutation(
		trpc.tag.update.mutationOptions({
			onSuccess: () => {
				refresh();
				stop();
			},
			onError: (e) => setError(apiError(e).message),
		}),
	);
	const remove = useMutation(trpc.tag.delete.mutationOptions());

	function begin(tag: (TagLike & { projectCount: number }) | null) {
		setEditing(tag ? tag.id : "new");
		setName(tag?.name ?? "");
		setColor(tag?.color ?? suggestColor(all));
		setError(null);
	}
	function submit() {
		const existing = editing === "new" ? undefined : (editing ?? undefined);
		const problem = tagNameError(name, all, existing);
		setError(problem);
		if (problem) return;
		if (existing) update.mutate({ id: existing, name: name.trim(), color });
		else create.mutate({ name: name.trim(), color });
	}

	const editor = (
		<div className="rounded-lg border border-line p-3">
			<TagFields
				name={name}
				color={color}
				error={error}
				autoFocus
				onName={(v) => {
					setName(v);
					setError(null);
				}}
				onColor={setColor}
				onSubmit={submit}
			/>
			<div className="mt-3 flex justify-end gap-2">
				<Button variant="ghost" size="sm" onClick={stop}>
					Cancel
				</Button>
				<Button
					variant="secondary"
					size="sm"
					loading={create.isPending || update.isPending}
					onClick={submit}
				>
					{editing === "new" ? "Create tag" : "Save"}
				</Button>
			</div>
		</div>
	);

	return (
		<DialogContent
			title="Manage tags"
			description="Tags are shared by the whole organization. Deleting one removes it from every project."
			size="md"
		>
			<div className="flex flex-col gap-3">
				{tags.isPending ? (
					<Skeleton className="h-24 w-full" />
				) : tags.isError ? (
					<p role="alert" className="text-xs text-danger">
						{apiError(tags.error).message}
					</p>
				) : (
					<ul className="flex flex-col divide-y divide-line" aria-label="Tags">
						{sortTags(all).map((t) =>
							editing === t.id ? (
								<li key={t.id} className="py-2">
									{editor}
								</li>
							) : (
								<li key={t.id} className="flex items-center gap-3 py-2">
									<TagChip tag={t} />
									<span className="num text-xs text-faint">
										{t.projectCount} project{t.projectCount === 1 ? "" : "s"}
									</span>
									<span className="ml-auto flex items-center gap-0.5">
										<IconButton
											label={`Edit ${t.name}`}
											icon={<PencilSimple />}
											size="sm"
											onClick={() => begin(t)}
										/>
										<IconButton
											label={`Delete ${t.name}`}
											icon={<Trash />}
											size="sm"
											className="hover:text-danger"
											onClick={() => setDeleting(t)}
										/>
									</span>
								</li>
							),
						)}
					</ul>
				)}
				{tags.isSuccess && all.length === 0 && editing !== "new" ? (
					<p className="text-[13px] text-muted">
						No tags yet. Try one per team or lifecycle, for example "customer-facing" or "internal".
					</p>
				) : null}
				{editing === "new" ? (
					editor
				) : (
					<Button
						variant="ghost"
						size="sm"
						className="self-start"
						leadingIcon={<Plus className="size-3.5" weight="bold" />}
						onClick={() => begin(null)}
					>
						New tag
					</Button>
				)}
			</div>
			<DialogFooter>
				<DialogClose asChild>
					<Button variant="ghost">Done</Button>
				</DialogClose>
			</DialogFooter>
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete the tag ${deleting?.name ?? ""}?`}
				description={
					deleting && deleting.projectCount > 0
						? `It is removed from ${deleting.projectCount} project${deleting.projectCount === 1 ? "" : "s"}. The projects themselves are not touched.`
						: "No project uses it."
				}
				confirmLabel="Delete tag"
				tone="danger"
				onConfirm={async () => {
					if (!deleting) return;
					try {
						await remove.mutateAsync({ id: deleting.id });
						refresh();
						toast.success("Tag deleted", { description: deleting.name });
					} catch (e) {
						toast.error("Could not delete the tag", { description: apiError(e).message });
					}
				}}
			/>
		</DialogContent>
	);
}
