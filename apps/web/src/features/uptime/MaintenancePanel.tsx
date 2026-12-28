import { PencilSimple, Plus, Trash, Wrench } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { FormAlert, formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input, Textarea } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { CheckPicker } from "./CheckPicker";
import { ToneBadge } from "./UptimeBar";
import {
	emptyMaintenanceForm,
	formFromMaintenance,
	MAINTENANCE_PHASE,
	type MaintenanceDto,
	type MaintenanceFormValues,
	toMaintenanceCreate,
	validateMaintenanceForm,
} from "./uptime-model";
import { useAllChecks } from "./use-checks";

type When = "all" | "active" | "upcoming" | "past";

const WHEN: readonly { value: When; label: string }[] = [
	{ value: "upcoming", label: "Scheduled" },
	{ value: "active", label: "In progress" },
	{ value: "past", label: "Finished" },
	{ value: "all", label: "All" },
];

export function MaintenancePanel() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [when, setWhen] = useState<When>("upcoming");
	const [dialog, setDialog] = useState<MaintenanceDto | "new" | null>(null);
	const [deleting, setDeleting] = useState<MaintenanceDto | null>(null);
	const query = useInfiniteQuery(
		trpc.uptime.maintenance.list.infiniteQueryOptions(
			{ limit: 25, when },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const remove = useMutation(
		trpc.uptime.maintenance.delete.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.uptime.pathFilter()),
		}),
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Field label="Filter maintenance windows" hideLabel>
					<Select
						size="sm"
						className="w-40"
						options={WHEN}
						value={when}
						onValueChange={(next) =>
							setWhen(WHEN.find((w) => w.value === next)?.value ?? "upcoming")
						}
					/>
				</Field>
				{can("uptime:create") ? (
					<Button variant="tint" leadingIcon={<Plus />} onClick={() => setDialog("new")}>
						Schedule maintenance
					</Button>
				) : null}
			</div>
			{query.isPending ? (
				<Skeleton className="h-32 w-full" />
			) : query.isError ? (
				<ErrorState
					title="Could not load maintenance windows"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : items.length === 0 ? (
				<EmptyState
					icon={Wrench}
					tone="uptime"
					title="No maintenance windows"
					description="While a window is open, its checks do not raise incidents or alerts and the status page shows maintenance instead of an outage."
				/>
			) : (
				<ul className="flex flex-col gap-3">
					{items.map((m) => {
						const phase = MAINTENANCE_PHASE[m.phase];
						return (
							<li
								key={m.id}
								className="flex flex-wrap items-start justify-between gap-3 rounded-xl border bg-surface-1 px-5 py-4"
							>
								<div className="min-w-0">
									<div className="flex flex-wrap items-center gap-2">
										<h3 className="text-[14px] font-medium text-fg">{m.title}</h3>
										<ToneBadge tone={phase.tone}>{phase.label}</ToneBadge>
									</div>
									<p className="num mt-1 text-xs text-muted">
										{formatDateTime(m.startsAt)} to {formatDateTime(m.endsAt)}
									</p>
									<p className="mt-1 text-xs text-faint">
										{m.checks.map((c) => c.name).join(", ") || "No checks"}
									</p>
									{m.message ? <p className="mt-2 text-[13px] text-muted">{m.message}</p> : null}
								</div>
								<div className="flex items-center gap-1">
									{can("uptime:update") ? (
										<IconButton
											label={`Edit ${m.title}`}
											icon={<PencilSimple />}
											size="sm"
											onClick={() => setDialog(m)}
										/>
									) : null}
									{can("uptime:delete") ? (
										<IconButton
											label={`Delete ${m.title}`}
											icon={<Trash />}
											size="sm"
											onClick={() => setDeleting(m)}
										/>
									) : null}
								</div>
							</li>
						);
					})}
				</ul>
			)}
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			{dialog !== null ? (
				<Dialog open onOpenChange={(o) => !o && setDialog(null)}>
					<Body
						onOpenChange={(o) => !o && setDialog(null)}
						{...(dialog === "new" ? {} : { maintenance: dialog })}
					/>
				</Dialog>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.title ?? "maintenance window"}?`}
				description="Its checks go back to alerting normally."
				confirmLabel="Delete window"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</div>
	);
}

function Body({
	onOpenChange,
	maintenance,
}: {
	onOpenChange: (open: boolean) => void;
	maintenance?: MaintenanceDto;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { checks } = useAllChecks();
	const [values, setValues] = useState<MaintenanceFormValues>(() =>
		maintenance ? formFromMaintenance(maintenance) : emptyMaintenanceForm(),
	);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const set = <K extends keyof MaintenanceFormValues>(key: K, value: MaintenanceFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));
	const done = (title: string) => {
		void queryClient.invalidateQueries(trpc.uptime.pathFilter());
		toast.success(title);
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(apiFieldErrors(apiError(e)));
	const create = useMutation(
		trpc.uptime.maintenance.create.mutationOptions({
			onSuccess: () => done("Maintenance scheduled"),
			onError,
		}),
	);
	const update = useMutation(
		trpc.uptime.maintenance.update.mutationOptions({
			onSuccess: () => done("Maintenance updated"),
			onError,
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateMaintenanceForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		const input = toMaintenanceCreate(values);
		if (maintenance) update.mutate({ id: maintenance.id, ...input });
		else create.mutate(input);
	}

	return (
		<DialogContent
			size="lg"
			title={maintenance ? `Edit ${maintenance.title}` : "Schedule maintenance"}
			description="Checks in the window keep running, but failures do not open incidents or send alerts, and status pages show maintenance."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-5"
				aria-label="Maintenance window"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<Field label="Title" required error={errors.title ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="Database upgrade"
						value={values.title}
						disabled={busy}
						onChange={(e) => set("title", e.target.value)}
					/>
				</Field>
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Starts" required error={errors.startsAt ?? null} helper="Your local time.">
						<Input
							type="datetime-local"
							value={values.startsAt}
							disabled={busy}
							onChange={(e) => set("startsAt", e.target.value)}
						/>
					</Field>
					<Field label="Ends" required error={errors.endsAt ?? null} helper="At most 14 days long.">
						<Input
							type="datetime-local"
							value={values.endsAt}
							disabled={busy}
							onChange={(e) => set("endsAt", e.target.value)}
						/>
					</Field>
				</div>
				<Field
					label="Message"
					error={errors.message ?? null}
					helper="Shown on the public status page."
				>
					<Textarea
						rows={3}
						value={values.message}
						disabled={busy}
						onChange={(e) => set("message", e.target.value)}
					/>
				</Field>
				<CheckPicker
					label="Checks in the window"
					checks={checks}
					value={values.checkIds}
					error={errors.checkIds ?? null}
					disabled={busy}
					onChange={(ids) => set("checkIds", ids)}
				/>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{maintenance ? "Save changes" : "Schedule"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
