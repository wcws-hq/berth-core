import { ArrowDown, ArrowUp, Plus, Trash, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { useDebouncedValue } from "@/features/services/hooks";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input, Textarea } from "@/ui/input";
import { Select } from "@/ui/select";
import { Sheet, SheetContent } from "@/ui/sheet";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { StatusView } from "./StatusView";
import {
	addComponent,
	addGroup,
	emptyStatusPageForm,
	formFromStatusPage,
	moveComponent,
	publicUrl,
	removeComponent,
	removeGroup,
	renameComponent,
	renameGroup,
	type StatusPageDto,
	type StatusPageFormValues,
	slugFromTitle,
	toPreviewInput,
	toStatusPageInput,
	unusedChecks,
	validateStatusPageForm,
} from "./uptime-model";
import { useAllChecks } from "./use-checks";

export interface StatusPageEditorProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Present when editing. */
	page?: StatusPageDto;
}

export function StatusPageEditor(props: StatusPageEditorProps) {
	return (
		<Sheet open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? (
				<SheetContent
					width="w-[min(76rem,100vw)]"
					title={props.page ? `Edit ${props.page.title}` : "New status page"}
					description="Choose what to show and how to name it. The preview is exactly what visitors see."
				>
					<Body {...props} />
				</SheetContent>
			) : null}
		</Sheet>
	);
}

function Body({ onOpenChange, page }: StatusPageEditorProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { checks, loading } = useAllChecks();
	const editing = page !== undefined;
	const [values, setValues] = useState<StatusPageFormValues>(() =>
		page ? formFromStatusPage(page) : emptyStatusPageForm(),
	);
	const [slugTouched, setSlugTouched] = useState(editing);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const set = <K extends keyof StatusPageFormValues>(key: K, value: StatusPageFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));
	const setGroups = (next: StatusPageFormValues["groups"]) => set("groups", next);

	const done = (title: string) => {
		void queryClient.invalidateQueries(trpc.uptime.statusPage.pathFilter());
		toast.success(title);
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(apiFieldErrors(apiError(e), "slug"));
	const create = useMutation(
		trpc.uptime.statusPage.create.mutationOptions({
			onSuccess: () => done("Status page created. It is private until you publish it."),
			onError,
		}),
	);
	const update = useMutation(
		trpc.uptime.statusPage.update.mutationOptions({
			onSuccess: () => done("Status page saved"),
			onError,
		}),
	);
	const busy = create.isPending || update.isPending;

	const debounced = useDebouncedValue(values, 500);
	const preview = useQuery({
		...trpc.uptime.statusPage.preview.queryOptions(toPreviewInput(debounced)),
		retry: false,
		placeholderData: (previous) => previous,
	});

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateStatusPageForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		const input = toStatusPageInput(values);
		if (page) update.mutate({ id: page.id, ...input });
		else create.mutate(input);
	}

	const free = unusedChecks(checks, values.groups);
	const nameOf = (id: string) => checks.find((c) => c.id === id)?.name ?? "Deleted check";

	return (
		<div className="grid min-h-full lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
			<form
				onSubmit={submit}
				noValidate
				aria-label="Status page"
				className="flex flex-col gap-5 border-b p-5 lg:border-r lg:border-b-0"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<Field label="Title" required error={errors.title ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="Acme status"
						value={values.title}
						disabled={busy}
						onChange={(e) => {
							const title = e.target.value;
							setValues((v) => ({
								...v,
								title,
								...(slugTouched ? {} : { slug: slugFromTitle(title) }),
							}));
						}}
					/>
				</Field>
				<Field
					label="Address"
					required
					error={errors.slug ?? null}
					helper={
						values.slug
							? publicUrl(window.location.origin, values.slug)
							: "Lowercase letters, digits and dashes."
					}
				>
					<Input
						mono
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						placeholder="acme"
						value={values.slug}
						disabled={busy}
						onChange={(e) => {
							setSlugTouched(true);
							set("slug", e.target.value);
						}}
					/>
				</Field>
				<Field label="Description" error={errors.description ?? null}>
					<Textarea
						rows={2}
						value={values.description}
						disabled={busy}
						onChange={(e) => set("description", e.target.value)}
					/>
				</Field>
				<div className="grid grid-cols-[8rem_minmax(0,1fr)] items-start gap-4">
					<Field label="History" error={errors.historyDays ?? null}>
						<Input
							mono
							inputMode="numeric"
							value={values.historyDays}
							disabled={busy}
							trailing={<span className="text-xs text-faint">days</span>}
							onChange={(e) => set("historyDays", e.target.value)}
						/>
					</Field>
					<div className="flex items-start justify-between gap-3 pt-6">
						<label htmlFor="page-hide-latency" className="text-[13px] text-fg">
							Hide response times
						</label>
						<Switch
							id="page-hide-latency"
							checked={values.hideLatency}
							disabled={busy}
							onCheckedChange={(v) => set("hideLatency", v)}
						/>
					</div>
				</div>

				<section aria-label="Components" className="flex flex-col gap-3 border-t pt-4">
					<div className="flex items-center justify-between">
						<h3 className="text-[13px] font-medium text-fg">Groups and components</h3>
						<Button
							size="sm"
							variant="outline"
							leadingIcon={<Plus />}
							disabled={busy}
							onClick={() => setGroups(addGroup(values.groups))}
						>
							Group
						</Button>
					</div>
					{errors.groups ? <FormAlert>{errors.groups}</FormAlert> : null}
					{values.groups.map((g) => (
						<div key={g.key} className="rounded-lg border bg-surface-1 p-3">
							<div className="flex items-center gap-2">
								<Input
									aria-label="Group name"
									value={g.name}
									disabled={busy}
									onChange={(e) => setGroups(renameGroup(values.groups, g.key, e.target.value))}
								/>
								<IconButton
									label={`Remove group ${g.name}`}
									icon={<Trash />}
									size="sm"
									disabled={busy}
									onClick={() => setGroups(removeGroup(values.groups, g.key))}
								/>
							</div>
							<ul className="mt-2 flex flex-col gap-2">
								{g.components.map((c) => (
									<li key={c.checkId} className="flex items-center gap-1.5">
										<Input
											aria-label={`Display name for ${nameOf(c.checkId)}`}
											value={c.name}
											disabled={busy}
											onChange={(e) =>
												setGroups(renameComponent(values.groups, g.key, c.checkId, e.target.value))
											}
										/>
										<IconButton
											label={`Move ${c.name} up`}
											icon={<ArrowUp />}
											size="sm"
											disabled={busy}
											onClick={() => setGroups(moveComponent(values.groups, g.key, c.checkId, -1))}
										/>
										<IconButton
											label={`Move ${c.name} down`}
											icon={<ArrowDown />}
											size="sm"
											disabled={busy}
											onClick={() => setGroups(moveComponent(values.groups, g.key, c.checkId, 1))}
										/>
										<IconButton
											label={`Remove ${c.name}`}
											icon={<X />}
											size="sm"
											disabled={busy}
											onClick={() => setGroups(removeComponent(values.groups, g.key, c.checkId))}
										/>
									</li>
								))}
							</ul>
							<div className="mt-2">
								<Field label={`Add a check to ${g.name}`} hideLabel>
									<Select
										size="sm"
										options={free.map((c) => ({ value: c.id, label: c.name }))}
										value=""
										placeholder={
											loading
												? "Loading checks"
												: free.length === 0
													? "All checks are on this page"
													: "Add a check"
										}
										disabled={busy || free.length === 0}
										onValueChange={(id) => {
											const check = free.find((c) => c.id === id);
											if (check) {
												setGroups(
													addComponent(values.groups, g.key, {
														checkId: check.id,
														name: check.name,
													}),
												);
											}
										}}
									/>
								</Field>
							</div>
						</div>
					))}
				</section>

				<div className="mt-auto flex items-center justify-end gap-2 border-t pt-4">
					<Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Create page"}
					</Button>
				</div>
			</form>

			<section className="min-w-0 bg-bg p-5 sm:p-8" aria-label="Preview">
				<p className="mb-4 text-xs tracking-wide text-faint uppercase">Preview</p>
				{preview.data ? (
					<StatusView view={preview.data} />
				) : preview.isError ? (
					<FormAlert tone="warn">
						The preview could not be loaded: {apiError(preview.error).message}
					</FormAlert>
				) : (
					<Skeleton className="h-64 w-full" />
				)}
			</section>
		</div>
	);
}
