import { ArrowsClockwise } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { RequirePermission } from "@/features/org/RequirePermission";
import { formatDateTime, SettingsBlock } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	applyState,
	confirmText,
	progressSteps,
	releaseBanner,
	type UpdateOverview,
} from "./updates-model";

function Progress({ o }: { o: UpdateOverview }) {
	const p = o.progress;
	if (!p) return <p className="text-[13px] text-muted">No update has run yet.</p>;
	const terminal = p.state === "rolled_back" || p.state === "failed";
	return (
		<div className="flex flex-col gap-3">
			<p className="text-[13px] text-fg">
				{p.from} to {p.to}: {p.message}
			</p>
			{terminal ? (
				<Badge tone={p.state === "failed" ? "danger" : "warn"}>
					{p.state === "failed" ? "Failed" : "Rolled back"}
				</Badge>
			) : (
				<ol className="flex flex-col gap-1 text-[13px]">
					{progressSteps(p.state).map((s) => (
						<li
							key={s.id}
							className={
								s.state === "pending"
									? "text-faint"
									: s.state === "active"
										? "text-fg"
										: "text-muted"
							}
						>
							{s.state === "done" ? "Done: " : s.state === "active" ? "Now: " : ""}
							{s.label}
						</li>
					))}
				</ol>
			)}
			{p.stalled ? (
				<p role="alert" className="text-[13px] text-warn">
					The host updater has not started. Check{" "}
					<span className="num">systemctl status wcws-updater.path</span>.
				</p>
			) : null}
		</div>
	);
}

function UpdatesBody({ o }: { o: UpdateOverview }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const owner = can("platform:update");
	const check = useMutation(trpc.updates.check.mutationOptions());
	const save = useMutation(trpc.updates.saveSettings.mutationOptions());
	const apply = useMutation(trpc.updates.install.mutationOptions());
	const [url, setUrl] = useState(o.settings.manifestUrl ?? "");
	const [confirm, setConfirm] = useState(false);
	useEffect(() => setUrl(o.settings.manifestUrl ?? ""), [o.settings.manifestUrl]);
	const refresh = () => void queryClient.invalidateQueries(trpc.updates.pathFilter());
	const banner = releaseBanner(o);
	const gate = applyState(o, owner);
	const urlFixed = o.settings.urlSource === "environment";
	return (
		<>
			<SettingsBlock
				title="Status"
				description="Installed version and the newest verified release."
				tone="release"
			>
				<div className="flex flex-col gap-4">
					<div className="flex flex-wrap items-center gap-3 text-[13px]">
						<span className="num">v{o.currentVersion}</span>
						<Badge tone={banner.tone}>{banner.label}</Badge>
						<span className="text-muted">{banner.text}</span>
					</div>
					<div className="flex flex-wrap items-center gap-3">
						<Button
							variant="outline"
							loading={check.isPending}
							leadingIcon={<ArrowsClockwise className="size-4" />}
							onClick={() =>
								check.mutate(undefined, {
									onSuccess: refresh,
									onError: (e) => {
										toast.error("The check failed", { description: apiError(e).message });
										refresh();
									},
								})
							}
						>
							Check now
						</Button>
						<Button variant="primary" disabled={!gate.allowed} onClick={() => setConfirm(true)}>
							Update now
						</Button>
						{gate.reason ? <span className="text-xs text-faint">{gate.reason}</span> : null}
					</div>
					<p className="text-xs text-faint">
						{o.check.checkedAt
							? `Last checked ${formatDateTime(o.check.checkedAt)}.`
							: "Never checked."}{" "}
						{o.pinnedKeys} pinned release key{o.pinnedKeys === 1 ? "" : "s"}.
					</p>
				</div>
			</SettingsBlock>
			{o.release ? (
				<SettingsBlock
					title={`Release ${o.release.version}`}
					description="Signed by the release key. Published "
					tone="release"
				>
					<div className="flex flex-col gap-3 text-[13px]">
						<p className="text-xs text-faint">
							{o.release.channel} channel, published {formatDateTime(o.release.publishedAt)},
							installable from {o.release.minimumFromVersion}
						</p>
						<pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border p-3 text-[12.5px]">
							{o.release.notes}
						</pre>
						<h3 className="font-medium text-fg">Migration notes</h3>
						<p className="text-muted">{o.release.migrationNotes}</p>
						<ul className="text-xs text-faint">
							{o.release.artifacts.map((a) => (
								<li key={a.name} className="num">
									{a.kind}: {a.name} ({formatBytes(a.size)}) sha256 {a.sha256.slice(0, 16)}...
								</li>
							))}
						</ul>
					</div>
				</SettingsBlock>
			) : null}
			<SettingsBlock
				title="Progress"
				description="Live while an update runs; the page keeps polling through the restart."
				tone="release"
			>
				<Progress o={o} />
			</SettingsBlock>
			<SettingsBlock
				title="Source"
				description="Where releases are published. Fetched only through the server's safe fetch, https only."
				tone="release"
			>
				<form
					className="flex flex-col gap-4"
					onSubmit={(e) => {
						e.preventDefault();
						save.mutate(
							{ manifestUrl: url.trim() === "" ? null : url.trim() },
							{
								onSuccess: () => {
									toast.success("Update source saved");
									refresh();
								},
								onError: (err) =>
									toast.error("Could not save", { description: apiError(err).message }),
							},
						);
					}}
				>
					<Field
						label="Manifest URL"
						helper={
							urlFixed
								? "Fixed by WCWS_UPDATE_MANIFEST_URL on the server."
								: "https URL of release.json; {channel} is replaced by the channel."
						}
					>
						<Input
							value={url}
							disabled={!owner || urlFixed}
							onChange={(e) => setUrl(e.target.value)}
							className="font-mono"
							aria-label="Manifest URL"
						/>
					</Field>
					<div className="flex flex-wrap items-center gap-3 text-[13px] text-muted">
						Channel
						{(["stable", "beta"] as const).map((c) => (
							<Button
								key={c}
								size="sm"
								variant={o.settings.channel === c ? "primary" : "outline"}
								disabled={!owner || o.settings.channelSource === "environment"}
								onClick={() => save.mutate({ channel: c }, { onSuccess: refresh })}
							>
								{c}
							</Button>
						))}
						<Switch
							id="auto-check"
							checked={o.settings.autoCheck}
							disabled={!owner}
							onCheckedChange={(v) => save.mutate({ autoCheck: v }, { onSuccess: refresh })}
						/>
						<label htmlFor="auto-check">Check automatically</label>
					</div>
					<div className="flex flex-wrap items-center gap-3 text-[13px] text-muted">
						<Switch
							id="auto-agents"
							checked={o.settings.autoAgents}
							disabled={!owner}
							onCheckedChange={(v) => save.mutate({ autoAgents: v }, { onSuccess: refresh })}
						/>
						<label htmlFor="auto-agents">Update servers automatically</label>
						<span className="basis-full text-xs text-faint">
							After Berth is updated, each server moves to the matching agent by itself: one at a
							time, and only when nothing is running on it.
						</span>
					</div>
					{owner && !urlFixed ? (
						<Button type="submit" variant="outline" loading={save.isPending} className="self-start">
							Save source
						</Button>
					) : null}
				</form>
			</SettingsBlock>
			<SettingsBlock title="History" tone="release">
				{o.history.length === 0 ? (
					<p className="text-[13px] text-muted">No updates yet.</p>
				) : (
					<ul className="flex flex-col text-[13px]">
						{o.history.map((h) => (
							<li
								key={`${h.id}-${h.outcome}`}
								className="flex justify-between gap-3 border-b py-1.5"
							>
								<span>
									{h.from} to {h.to}: {h.outcome.replace("_", " ")}
								</span>
								<span className="text-muted">{formatDateTime(h.at)}</span>
							</li>
						))}
					</ul>
				)}
			</SettingsBlock>
			<ConfirmDialog
				open={confirm}
				onOpenChange={setConfirm}
				title={`Install ${o.release?.version ?? ""}?`}
				description={confirmText(o)}
				confirmLabel="Update now"
				onConfirm={async () => {
					if (!o.release) return;
					try {
						await apply.mutateAsync({
							version: o.release.version,
							manifestSha256: o.release.manifestSha256,
						});
						toast.success("Update requested");
						refresh();
					} catch (e) {
						toast.error("Could not request the update", { description: apiError(e).message });
					}
				}}
			/>
		</>
	);
}

export function UpdatesPage() {
	const trpc = useTRPC();
	const status = useQuery({
		...trpc.updates.status.queryOptions(),
		refetchInterval: (q) => (q.state.data?.progress?.active ? 2000 : 30_000),
		retry: true,
	});
	return (
		<RequirePermission permission="platform:read">
			<div className="flex flex-col">
				<SectionHeader id="updates" />
				{status.isError && !status.data ? (
					<ErrorState
						title="Could not load update status"
						error={status.error}
						onRetry={() => void status.refetch()}
					/>
				) : !status.data ? (
					<Skeleton className="mt-6 h-64 w-full" />
				) : (
					<UpdatesBody o={status.data} />
				)}
			</div>
		</RequirePermission>
	);
}
