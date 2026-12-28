import { CheckCircle, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { INCIDENT_STATUSES } from "@wcws/shared";
import { type FormEvent, useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { formatSeconds } from "@/features/schedules/schedule-model";
import { relativeTime } from "@/features/services/format";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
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
	emptyIncidentForm,
	formFromIncident,
	IMPACT_LABEL,
	INCIDENT_STATUS_LABEL,
	INCIDENT_STATUS_TONE,
	type IncidentDto,
	type IncidentFormValues,
	toIncidentCreate,
	toIncidentUpdate,
	validateIncidentForm,
} from "./uptime-model";
import { useAllChecks } from "./use-checks";

type StateFilter = "open" | "resolved" | "all";

const FILTERS: readonly { value: StateFilter; label: string }[] = [
	{ value: "open", label: "Open" },
	{ value: "resolved", label: "Resolved" },
	{ value: "all", label: "All" },
];

const STATUS_OPTIONS = INCIDENT_STATUSES.map((value) => ({
	value,
	label: INCIDENT_STATUS_LABEL[value],
}));

const IMPACT_OPTIONS = (["down", "degraded"] as const).map((value) => ({
	value,
	label: IMPACT_LABEL[value],
}));

export function IncidentsPanel() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [filter, setFilter] = useState<StateFilter>("open");
	const [dialog, setDialog] = useState<IncidentDto | "new" | null>(null);
	const [deleting, setDeleting] = useState<IncidentDto | null>(null);
	const query = useInfiniteQuery(
		trpc.uptime.incident.list.infiniteQueryOptions(
			{ limit: 25, state: filter },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const resolve = useMutation(
		trpc.uptime.incident.update.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.uptime.pathFilter()),
			onError: (e) =>
				toast.error("Could not resolve the incident", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.uptime.incident.delete.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.uptime.pathFilter()),
		}),
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Field label="Filter incidents" hideLabel>
					<Select
						size="sm"
						className="w-36"
						options={FILTERS}
						value={filter}
						onValueChange={(next) =>
							setFilter(FILTERS.find((f) => f.value === next)?.value ?? "open")
						}
					/>
				</Field>
				{can("uptime:create") ? (
					<Button variant="tint" leadingIcon={<Plus />} onClick={() => setDialog("new")}>
						New incident
					</Button>
				) : null}
			</div>
			{query.isPending ? (
				<Skeleton className="h-32 w-full" />
			) : query.isError ? (
				<ErrorState
					title="Could not load incidents"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : items.length === 0 ? (
				<EmptyState
					icon={CheckCircle}
					tone="uptime"
					title={filter === "open" ? "No open incidents" : "No incidents"}
					description="Incidents open on their own when a check is confirmed down, and close when it recovers. Open one by hand to tell your users about something the checks cannot see."
				/>
			) : (
				<ul className="flex flex-col gap-3">
					{items.map((i) => (
						<li key={i.id} className="rounded-xl border bg-surface-1 px-5 py-4">
							<div className="flex flex-wrap items-start justify-between gap-3">
								<div className="min-w-0">
									<div className="flex flex-wrap items-center gap-2">
										<h3 className="text-[14px] font-medium text-fg">{i.title}</h3>
										<ToneBadge tone={INCIDENT_STATUS_TONE[i.status]}>
											{INCIDENT_STATUS_LABEL[i.status]}
										</ToneBadge>
										<Badge tone={i.impact === "down" ? "danger" : "warn"} size="sm">
											{IMPACT_LABEL[i.impact]}
										</Badge>
										<Badge size="sm">{i.kind === "auto" ? "Automatic" : "Manual"}</Badge>
									</div>
									<p className="mt-1 text-xs text-muted">
										{i.checks.map((c) => c.name).join(", ") || "No checks"}
									</p>
									<p className="num mt-1 text-xs text-faint">
										Started {relativeTime(i.startedAt)}
										{i.resolvedAt
											? `, lasted ${formatSeconds(i.durationSec)}`
											: `, ${formatSeconds(i.durationSec)} so far`}
									</p>
									{i.cause ? <p className="mt-1 text-xs text-faint">Cause: {i.cause}</p> : null}
								</div>
								<div className="flex items-center gap-1">
									{can("uptime:update") && i.status !== "resolved" ? (
										<Button
											size="sm"
											variant="outline"
											disabled={resolve.isPending}
											onClick={() => resolve.mutate({ id: i.id, status: "resolved" })}
										>
											Resolve
										</Button>
									) : null}
									{can("uptime:update") ? (
										<IconButton
											label={`Update ${i.title}`}
											icon={<PencilSimple />}
											size="sm"
											onClick={() => setDialog(i)}
										/>
									) : null}
									{can("uptime:delete") ? (
										<IconButton
											label={`Delete ${i.title}`}
											icon={<Trash />}
											size="sm"
											onClick={() => setDeleting(i)}
										/>
									) : null}
								</div>
							</div>
							{i.updates.length > 0 ? (
								<ol className="mt-3 flex flex-col gap-2 border-l pl-4">
									{[...i.updates]
										.reverse()
										.slice(0, 3)
										.map((u) => (
											<li key={`${u.at}|${u.status}`} className="text-[13px]">
												<span className="font-medium text-fg">
													{INCIDENT_STATUS_LABEL[u.status]}
												</span>
												<span className="num ml-2 text-xs text-faint">{relativeTime(u.at)}</span>
												<p className="text-muted">{u.message}</p>
											</li>
										))}
								</ol>
							) : null}
						</li>
					))}
				</ul>
			)}
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			{dialog !== null ? (
				<IncidentDialog
					open
					onOpenChange={(o) => !o && setDialog(null)}
					{...(dialog === "new" ? {} : { incident: dialog })}
				/>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.title ?? "incident"}?`}
				description="The incident and its timeline are removed from the console and from every status page."
				confirmLabel="Delete incident"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</div>
	);
}

function IncidentDialog({
	open,
	onOpenChange,
	incident,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	incident?: IncidentDto;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{open ? <Body onOpenChange={onOpenChange} {...(incident ? { incident } : {})} /> : null}
		</Dialog>
	);
}

function Body({
	onOpenChange,
	incident,
}: {
	onOpenChange: (open: boolean) => void;
	incident?: IncidentDto;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { checks } = useAllChecks();
	const [values, setValues] = useState<IncidentFormValues>(() =>
		incident ? formFromIncident(incident) : emptyIncidentForm(),
	);
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const set = <K extends keyof IncidentFormValues>(key: K, value: IncidentFormValues[K]) =>
		setValues((v) => ({ ...v, [key]: value }));
	const done = (title: string) => {
		void queryClient.invalidateQueries(trpc.uptime.pathFilter());
		toast.success(title);
		onOpenChange(false);
	};
	const onError = (e: unknown) => setErrors(apiFieldErrors(apiError(e)));
	const create = useMutation(
		trpc.uptime.incident.create.mutationOptions({
			onSuccess: () => done("Incident opened"),
			onError,
		}),
	);
	const update = useMutation(
		trpc.uptime.incident.update.mutationOptions({
			onSuccess: () => done("Incident updated"),
			onError,
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateIncidentForm(values);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (incident) update.mutate(toIncidentUpdate(incident, values));
		else create.mutate(toIncidentCreate(values));
	}

	return (
		<DialogContent
			size="lg"
			title={incident ? `Update ${incident.title}` : "New incident"}
			description={
				incident
					? "Post a new line on the timeline. Visitors of the status pages that show these checks see it."
					: "Tell visitors about a problem the checks cannot see. It stays open until you resolve it."
			}
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5" aria-label="Incident">
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				<Field label="Title" required error={errors.title ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="Checkout is slow"
						value={values.title}
						disabled={busy}
						onChange={(e) => set("title", e.target.value)}
					/>
				</Field>
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Status">
						<Select
							options={STATUS_OPTIONS}
							value={values.status}
							disabled={busy}
							onValueChange={(next) =>
								set(
									"status",
									STATUS_OPTIONS.find((o) => o.value === next)?.value ?? "investigating",
								)
							}
						/>
					</Field>
					<Field label="Impact">
						<Select
							options={IMPACT_OPTIONS}
							value={values.impact}
							disabled={busy}
							onValueChange={(next) => set("impact", next === "degraded" ? "degraded" : "down")}
						/>
					</Field>
				</div>
				<Field
					label={incident ? "Update for the timeline" : "Message"}
					error={errors.message ?? null}
					helper="Shown on the public status page."
				>
					<Textarea
						rows={4}
						value={values.message}
						disabled={busy}
						onChange={(e) => set("message", e.target.value)}
					/>
				</Field>
				<CheckPicker
					label="Affected checks"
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
						{incident ? "Post update" : "Open incident"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
