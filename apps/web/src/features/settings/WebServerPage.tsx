import { CheckCircle, Circle, DownloadSimple, WarningCircle, XCircle } from "@phosphor-icons/react";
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
	type BackupStatus,
	type BrowserFacts,
	backupBanner,
	buildChecklist,
	type CheckState,
	diskUsedRatio,
	downloadName,
	formatUptime,
	type PlatformInfo,
} from "./web-server-model";

const DOWNLOAD_PATH = "/api/platform/backup/download";

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="eyebrow">{label}</dt>
			<dd className="mt-1 truncate text-[13px] text-fg">{children}</dd>
		</div>
	);
}

function InstanceFacts({ info }: { info: PlatformInfo }) {
	const used = diskUsedRatio(info.dataDir);
	return (
		<dl className="grid gap-x-8 gap-y-5 sm:grid-cols-2 xl:grid-cols-3">
			<Fact label="Public base URL">{info.baseUrl}</Fact>
			<Fact label="Gateway URL">{info.gatewayUrl}</Fact>
			<Fact label="HTTPS">
				<Badge tone={info.baseUrlHttps ? "success" : "warn"}>
					{info.baseUrlHttps ? "https" : "plain http"}
				</Badge>{" "}
				<Badge tone={info.secureCookies ? "success" : "warn"}>
					cookies {info.secureCookies ? "Secure" : "not Secure"}
				</Badge>
			</Fact>
			<Fact label="Version">{info.version}</Fact>
			<Fact label="Uptime">{formatUptime(info.uptimeSec)}</Fact>
			<Fact label="Database">
				{info.database.ok ? (
					<span>
						healthy, {info.database.latencyMs} ms, PostgreSQL {info.database.serverVersion}
					</span>
				) : (
					<span className="text-danger">{info.database.error ?? "unreachable"}</span>
				)}
			</Fact>
			<Fact label="Listening">
				{info.bind}:{info.port} {info.loopbackBind ? "(loopback only)" : null}
			</Fact>
			<Fact label="Data directory">{info.dataDir.path}</Fact>
			<Fact label="Disk">
				{info.dataDir.freeBytes === null || info.dataDir.totalBytes === null
					? "not reported"
					: `${formatBytes(info.dataDir.freeBytes)} free of ${formatBytes(info.dataDir.totalBytes)}${used === null ? "" : ` (${Math.round(used * 100)}% used)`}`}
			</Fact>
			{info.dataDir.usage.map((u) => (
				<Fact key={u.name} label={`data/${u.name}`}>
					{formatBytes(u.bytes)}, {u.files} files{u.truncated ? " (partial count)" : ""}
				</Fact>
			))}
			<Fact label="Edge and ACME">
				Traefik obtains and renews the certificate for the base URL host with the HTTP-01 challenge
				on port 80; certificates live in the acme volume.
			</Fact>
		</dl>
	);
}

const STATE_ICON: Record<CheckState, React.ReactNode> = {
	pass: <CheckCircle weight="fill" className="size-4 text-success" aria-label="passed" />,
	fail: <XCircle weight="fill" className="size-4 text-danger" aria-label="failed" />,
	warn: <WarningCircle weight="fill" className="size-4 text-warn" aria-label="needs attention" />,
	pending: <Circle className="size-4 text-faint" aria-label="not checked" />,
};

function Checklist({ info }: { info: PlatformInfo }) {
	const trpc = useTRPC();
	const check = useQuery({
		...trpc.platform.selfCheck.queryOptions(),
		staleTime: 30_000,
		retry: false,
	});
	const [reachable, setReachable] = useState<boolean | null>(null);
	useEffect(() => {
		let live = true;
		fetch("/readyz", { cache: "no-store" }).then(
			(r) => live && setReachable(r.ok),
			() => live && setReachable(false),
		);
		return () => {
			live = false;
		};
	}, []);
	const browser: BrowserFacts = {
		origin: window.location.origin,
		secureContext: window.isSecureContext,
		reachable,
	};
	const items = buildChecklist(info, check.data, browser);
	return (
		<div className="flex flex-col gap-4">
			<ol className="flex flex-col gap-3">
				{items.map((i, n) => (
					<li key={i.id} className="flex gap-3">
						<span className="mt-0.5 shrink-0">{STATE_ICON[i.state]}</span>
						<div className="min-w-0">
							<p className="text-[13px] text-fg">
								<span className="num text-faint">{n + 1}. </span>
								{i.title}
							</p>
							<p className="text-[12.5px] text-muted">{i.detail}</p>
							{i.command ? (
								<code className="mt-1 block overflow-x-auto rounded bg-white/[0.04] px-2 py-1 font-mono text-[12px] text-fg">
									{i.command}
								</code>
							) : null}
						</div>
					</li>
				))}
			</ol>
			<p className="text-xs text-faint">
				The checks only look up this installation's own configured names. To test certificates
				safely first, point WCWS_ACME_CA_SERVER at the Let's Encrypt staging CA, then remove it
				(docs/DEPLOY.md, TLS).
			</p>
			{check.isError ? (
				<ErrorState
					title="The server self-check failed"
					error={check.error}
					onRetry={() => void check.refetch()}
				/>
			) : null}
		</div>
	);
}

function Backups() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const status = useQuery({ ...trpc.platform.backup.status.queryOptions(), refetchInterval: 5000 });
	const run = useMutation(trpc.platform.backup.run.mutationOptions());
	const save = useMutation(trpc.platform.backup.setSchedule.mutationOptions());
	const remove = useMutation(trpc.platform.backup.delete.mutationOptions());
	const [downloading, setDownloading] = useState(false);
	const [doomed, setDoomed] = useState<string | null>(null);
	const [cron, setCron] = useState("");
	const [keep, setKeep] = useState("7");
	const [enabled, setEnabled] = useState(false);
	const loaded = status.data?.schedule;
	useEffect(() => {
		if (!loaded) return;
		setCron(loaded.cron);
		setKeep(String(loaded.keep));
		setEnabled(loaded.enabled);
	}, [loaded]);
	const refresh = () => void queryClient.invalidateQueries(trpc.platform.backup.pathFilter());

	if (status.isError)
		return (
			<ErrorState
				title="Could not load backup status"
				error={status.error}
				onRetry={() => void status.refetch()}
			/>
		);
	if (!status.data) return <Skeleton className="h-40 w-full" />;
	const s: BackupStatus = status.data;
	const banner = backupBanner(s);
	const usable = s.pgDump.available && s.compatible !== false;

	async function download() {
		setDownloading(true);
		try {
			// POST with the session cookie; the browser's Origin header satisfies the control plane's CSRF check.
			const res = await fetch(DOWNLOAD_PATH, { method: "POST", credentials: "same-origin" });
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { error?: string } | null;
				throw new Error(body?.error ?? `The server answered ${res.status}`);
			}
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = downloadName(res.headers.get("content-disposition"), "wcws-platform.dump.age");
			a.click();
			URL.revokeObjectURL(url);
			toast.success("Platform backup downloaded", {
				description: "It is encrypted with your organization's age key.",
			});
		} catch (e) {
			toast.error("The backup could not be downloaded", {
				description: e instanceof Error ? e.message : "failed",
			});
		} finally {
			setDownloading(false);
		}
	}

	async function saveSchedule() {
		try {
			await save.mutateAsync({ enabled, cron: cron.trim(), keep: Number(keep) });
			toast.success("Backup schedule saved");
			refresh();
		} catch (e) {
			toast.error("Could not save the schedule", { description: apiError(e).message });
		}
	}

	return (
		<div className="flex flex-col gap-6">
			<p
				role={banner.tone === "ok" ? undefined : "alert"}
				className={`rounded-md border px-3 py-2 text-[13px] ${banner.tone === "ok" ? "border-line text-muted" : "border-danger/30 bg-danger-soft text-danger"}`}
			>
				{banner.text}
			</p>
			<div className="rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-[13px] text-warn">
				A platform backup holds the database only. The master key under{" "}
				<span className="num">data/keys</span> is not in it and has to be backed up separately, and
				off this server. Without it the encrypted secrets in the database cannot be read.
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					variant="primary"
					disabled={!usable || s.running}
					loading={downloading}
					leadingIcon={<DownloadSimple className="size-4" />}
					onClick={() => void download()}
				>
					Download encrypted backup
				</Button>
				<Button
					variant="outline"
					disabled={!usable || s.running}
					loading={run.isPending || s.running}
					onClick={() =>
						run.mutate(undefined, {
							onSuccess: () => {
								toast.success("Backup started", {
									description: "It is written to the backups folder on this server.",
								});
								refresh();
							},
							onError: (e) =>
								toast.error("Could not start the backup", { description: apiError(e).message }),
						})
					}
				>
					Back up to the server now
				</Button>
				<span className="text-xs text-faint">
					Encrypted to{" "}
					{s.recipient ? (
						<span className="num">{s.recipient.slice(0, 16)}...</span>
					) : (
						"a key created on first use"
					)}
					. Limits: {formatBytes(s.limits.maxBytes)}, {s.limits.timeoutSec / 60} min.
				</span>
			</div>

			<form
				className="flex flex-wrap items-end gap-4"
				onSubmit={(e) => {
					e.preventDefault();
					void saveSchedule();
				}}
			>
				<Field label="Scheduled backups (UTC)" helper="Five-field cron, at most hourly.">
					<Input
						value={cron}
						onChange={(e) => setCron(e.target.value)}
						className="w-44 font-mono"
						aria-label="Cron expression"
					/>
				</Field>
				<Field label="Keep">
					<Input
						value={keep}
						inputMode="numeric"
						onChange={(e) => setKeep(e.target.value)}
						className="w-20"
						aria-label="Backups to keep"
					/>
				</Field>
				<div className="flex items-center gap-2 pb-2 text-[13px] text-muted">
					<Switch id="platform-backup-enabled" checked={enabled} onCheckedChange={setEnabled} />
					<label htmlFor="platform-backup-enabled">Enabled</label>
				</div>
				<Button type="submit" variant="outline" loading={save.isPending}>
					Save schedule
				</Button>
			</form>
			<p className="text-xs text-faint">
				{s.schedule.nextRunAt ? `Next run ${formatDateTime(s.schedule.nextRunAt)}. ` : null}
				{s.schedule.lastRunAt
					? `Last run ${formatDateTime(s.schedule.lastRunAt)}: ${s.schedule.lastStatus}${s.schedule.lastError ? `, ${s.schedule.lastError}` : ""}.`
					: "No scheduled run yet."}
			</p>

			<section aria-label="Stored backups">
				<h3 className="mb-2 text-[13px] font-medium text-fg">On this server</h3>
				<p className="mb-2 text-xs text-faint num">{s.directory}</p>
				{s.files.length === 0 ? (
					<p className="text-[13px] text-muted">No backups stored yet.</p>
				) : (
					<ul className="flex flex-col text-[13px]">
						{s.files.map((f) => (
							<li key={f.name} className="flex items-center justify-between gap-3 border-b py-1.5">
								<span className="num truncate">{f.name}</span>
								<span className="flex items-center gap-3 text-muted">
									{formatBytes(f.sizeBytes)}, {formatDateTime(f.createdAt)}
									<Button size="sm" variant="ghost" onClick={() => setDoomed(f.name)}>
										Delete
									</Button>
								</span>
							</li>
						))}
					</ul>
				)}
			</section>
			<ConfirmDialog
				open={doomed !== null}
				onOpenChange={(open) => !open && setDoomed(null)}
				title="Delete this backup?"
				description={doomed ?? ""}
				confirmLabel="Delete"
				tone="danger"
				onConfirm={async () => {
					if (!doomed) return;
					try {
						await remove.mutateAsync({ name: doomed });
						toast.success("Backup deleted");
						refresh();
					} catch (e) {
						toast.error("Could not delete the backup", { description: apiError(e).message });
					}
				}}
			/>
		</div>
	);
}

export function WebServerPage() {
	const trpc = useTRPC();
	const can = useCan();
	const info = useQuery({ ...trpc.platform.info.queryOptions(), refetchInterval: 30_000 });
	return (
		<RequirePermission permission="platform:read">
			<div className="flex flex-col">
				<SectionHeader id="webServer" />
				{info.isError ? (
					<ErrorState
						title="Could not load instance information"
						error={info.error}
						onRetry={() => void info.refetch()}
					/>
				) : !info.data ? (
					<Skeleton className="mt-6 h-64 w-full" />
				) : (
					<>
						<SettingsBlock
							title="This installation"
							description="Read-only. Change these with the environment of the control plane."
						>
							<InstanceFacts info={info.data} />
						</SettingsBlock>
						<SettingsBlock
							title="HTTPS and domain"
							description="The steps from the deployment guide, with live checks."
						>
							<Checklist info={info.data} />
						</SettingsBlock>
						<SettingsBlock
							title="Platform backups"
							description="An encrypted dump of the control plane database. Owners only."
						>
							{can("platform:backup") ? (
								<Backups />
							) : (
								<p className="text-[13px] text-muted">
									Only owners can download or schedule platform backups.
								</p>
							)}
						</SettingsBlock>
					</>
				)}
			</div>
		</RequirePermission>
	);
}
