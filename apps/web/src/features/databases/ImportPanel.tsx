import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { useEffect, useState } from "react";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { toast } from "@/ui/toast";
import { DumpImport } from "./DumpSource";
import { ENGINE_LABEL, type EngineId } from "./database-model";
import { acceptsDump } from "./dump-model";
import {
	EMPTY_IMPORT_FORM,
	ENGINE_CHOICES,
	formatElapsed,
	IMPORT_STATUS_LABEL,
	IMPORT_STATUS_TONE,
	type ImportFormState,
	STAGE_LABEL,
	sourceProblem,
	TLS_OPTIONS,
	toSourceInput,
} from "./import-model";
import { Fact, type ImportChoices, ImportOptions, SourceSection } from "./import-parts";

type Outputs = inferRouterOutputs<AppRouter>["database"];
type ProbeResult = Outputs["importProbe"];
type ImportView = Outputs["importStatus"];
type LogLine = ImportView["log"][number];

const POLL_MS = 1500;
const LOG_PAGE = 500;

/* ------------------------------------------------------------------ source */

function SourceForm({
	form,
	onChange,
	disabled,
}: {
	form: ImportFormState;
	onChange: (next: ImportFormState) => void;
	disabled: boolean;
}) {
	const set = <K extends keyof ImportFormState>(key: K, value: ImportFormState[K]) =>
		onChange({ ...form, [key]: value });
	return (
		<div className="flex max-w-xl flex-col gap-4">
			<fieldset className="flex gap-2" aria-label="How to describe the source">
				<Button
					variant={form.mode === "url" ? "primary" : "secondary"}
					size="sm"
					aria-pressed={form.mode === "url"}
					onClick={() => set("mode", "url")}
				>
					Connection URL
				</Button>
				<Button
					variant={form.mode === "fields" ? "primary" : "secondary"}
					size="sm"
					aria-pressed={form.mode === "fields"}
					onClick={() => set("mode", "fields")}
				>
					Separate fields
				</Button>
			</fieldset>
			{form.mode === "url" ? (
				<Field
					label="Connection URL"
					helper="For example postgresql://user:password@old-server:5432/database. The scheme tells Berth the engine. The password is used for this import only and is not stored."
				>
					<PasswordInput
						mono
						autoComplete="off"
						spellCheck={false}
						value={form.url}
						disabled={disabled}
						onChange={(e) => set("url", e.target.value)}
					/>
				</Field>
			) : (
				<>
					<Field
						label="Engine"
						helper="Leave it on detect and Berth looks at what answers on the port."
					>
						<Select
							options={ENGINE_CHOICES}
							value={form.engine}
							disabled={disabled}
							onValueChange={(v) => set("engine", v as ImportFormState["engine"])}
						/>
					</Field>
					<div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
						<Field label="Host">
							<Input
								mono
								autoComplete="off"
								value={form.host}
								disabled={disabled}
								onChange={(e) => set("host", e.target.value)}
							/>
						</Field>
						<Field label="Port">
							<Input
								mono
								inputMode="numeric"
								autoComplete="off"
								value={form.port}
								disabled={disabled}
								onChange={(e) => set("port", e.target.value)}
							/>
						</Field>
					</div>
					<div className="grid grid-cols-2 gap-3">
						<Field label="User">
							<Input
								mono
								autoComplete="off"
								value={form.username}
								disabled={disabled}
								onChange={(e) => set("username", e.target.value)}
							/>
						</Field>
						<Field label="Password">
							<PasswordInput
								mono
								autoComplete="off"
								value={form.password}
								disabled={disabled}
								onChange={(e) => set("password", e.target.value)}
							/>
						</Field>
					</div>
					<div className="grid grid-cols-2 gap-3">
						<Field label="Database" helper="For Redis, the database number (usually 0).">
							<Input
								mono
								autoComplete="off"
								value={form.database}
								disabled={disabled}
								onChange={(e) => set("database", e.target.value)}
							/>
						</Field>
						<Field label="Auth database" helper="MongoDB only.">
							<Input
								mono
								autoComplete="off"
								value={form.authSource}
								disabled={disabled}
								onChange={(e) => set("authSource", e.target.value)}
							/>
						</Field>
					</div>
				</>
			)}
			<Field label="TLS">
				<Select
					options={TLS_OPTIONS}
					value={form.tls}
					disabled={disabled}
					onValueChange={(v) => set("tls", v as ImportFormState["tls"])}
				/>
			</Field>
		</div>
	);
}

/* ------------------------------------------------------------------- probe */

const VIA_LABEL = {
	url: "from the URL",
	choice: "as chosen",
	port: "found by looking at the port",
};

function ProbeSummary({ probe }: { probe: ProbeResult }) {
	const s = probe.source;
	return (
		<div className="flex flex-col gap-4" data-testid="probe-result">
			<dl className="grid grid-cols-2 gap-x-8 gap-y-4 sm:grid-cols-4">
				<Fact label="Engine">
					{ENGINE_LABEL[s.engine as EngineId]}{" "}
					<span className="text-muted">({VIA_LABEL[s.detectedBy]})</span>
				</Fact>
				<Fact label="Version">
					<span className="num">{s.version}</span>
				</Fact>
				<Fact label="Size">
					<span className="num">{formatBytes(s.sizeBytes)}</span>
				</Fact>
				<Fact
					label={
						s.objectLabel === "tables"
							? "Tables"
							: s.objectLabel === "keys"
								? "Keys"
								: "Collections"
					}
				>
					<span className="num">{s.objects}</span>
				</Fact>
			</dl>
			{probe.compatibility.ok ? (
				<>
					<FormAlert tone="success">
						This {ENGINE_LABEL[s.engine as EngineId]} source can be imported into{" "}
						{ENGINE_LABEL[probe.target.engine as EngineId]} {probe.target.version}.
					</FormAlert>
					{probe.compatibility.warnings.map((w) => (
						<FormAlert key={w} tone="warn">
							{w}
						</FormAlert>
					))}
				</>
			) : (
				<FormAlert>{probe.compatibility.reason}</FormAlert>
			)}
		</div>
	);
}

/* ---------------------------------------------------------------- progress */

function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

/** Polls one import and accumulates its log by cursor, so a long log is fetched once, in pages. */
function useImportRun(importId: string) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [view, setView] = useState<ImportView | null>(null);
	const [lines, setLines] = useState<LogLine[]>([]);
	const [error, setError] = useState<unknown>(null);

	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cursor = 0;
		setView(null);
		setLines([]);
		const tick = async () => {
			let again = POLL_MS;
			try {
				const data = await queryClient.fetchQuery({
					...trpc.database.importStatus.queryOptions({ id: importId, afterLogId: cursor }),
					staleTime: 0,
				});
				if (stopped) return;
				setError(null);
				setView(data);
				if (data.log.length > 0) {
					cursor = data.log[data.log.length - 1]?.id ?? cursor;
					setLines((prev) => [...prev, ...data.log]);
				}
				if (data.log.length >= LOG_PAGE) again = 0;
				else if (data.status !== "running") return;
			} catch (e) {
				if (stopped) return;
				setError(e);
			}
			timer = setTimeout(() => void tick(), again);
		};
		void tick();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [importId, queryClient, trpc]);

	return { view, lines, error };
}

function VerificationTable({ v }: { v: NonNullable<ImportView["verification"]> }) {
	// An import from a dump file has no source to count: the rows list what arrived in the target.
	const compared = v.sourceObjects !== null;
	return (
		<div className="flex flex-col gap-3" data-testid="verification">
			<FormAlert tone={v.ok ? "success" : "warn"}>
				{!compared
					? `${v.targetObjects} ${v.objectLabel} arrived in the target.`
					: v.ok
						? `Every compared ${v.objectLabel === "keys" ? "count" : "object"} matches: ${v.sourceObjects} ${v.objectLabel} on both sides.`
						: `The two sides differ: ${v.sourceObjects} ${v.objectLabel} in the source, ${v.targetObjects} in the target. Mismatches are marked below.`}
			</FormAlert>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>{v.objectLabel === "keys" ? "Count" : "Name"}</TableHead>
						{compared ? <TableHead className="text-right">Source</TableHead> : null}
						<TableHead className="text-right">{compared ? "Target" : "In the target"}</TableHead>
						{compared ? <TableHead>Result</TableHead> : null}
					</TableRow>
				</TableHeader>
				<TableBody>
					{v.rows.map((r) => (
						<TableRow
							key={r.name}
							data-ok={r.ok}
							className={r.ok ? undefined : "bg-danger-soft/40"}
						>
							<TableCell className="num">{r.name}</TableCell>
							{compared ? (
								<TableCell className="num text-right">{r.source ?? "missing"}</TableCell>
							) : null}
							<TableCell className="num text-right">{r.target ?? "missing"}</TableCell>
							{compared ? (
								<TableCell>
									{r.ok ? (
										<span className="inline-flex items-center gap-1 text-success">
											<CheckCircle aria-hidden className="size-3.5" /> Match
										</span>
									) : (
										<span className="inline-flex items-center gap-1 text-danger">
											<WarningCircle aria-hidden className="size-3.5" /> Mismatch
										</span>
									)}
								</TableCell>
							) : null}
						</TableRow>
					))}
				</TableBody>
			</Table>
			{v.omitted > 0 ? (
				<p className="text-xs text-muted">
					{v.omitted} more {v.objectLabel} were counted but{" "}
					{compared ? "not compared one by one" : "are not listed"}.
				</p>
			) : null}
		</div>
	);
}

function ImportProgress({ importId, onDone }: { importId: string; onDone: () => void }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { view, lines, error } = useImportRun(importId);
	const cancel = useMutation(trpc.database.importCancel.mutationOptions());
	const running = view?.status === "running";
	const now = useNow(running);

	if (error && !view) {
		return <ErrorState title="Could not load this import" error={error} />;
	}
	if (!view) return <Skeleton className="h-40 w-full" aria-busy="true" />;

	const elapsed = running ? now - Date.parse(view.startedAt) : view.elapsedMs;

	async function stop() {
		try {
			await cancel.mutateAsync({ id: importId });
			toast.success("Stopping the import");
		} catch (e) {
			toast.error("Could not cancel", { description: apiError(e).message });
		}
	}

	return (
		<div className="flex flex-col gap-5" data-testid="import-progress">
			<div className="flex flex-wrap items-center gap-3">
				<Badge tone={IMPORT_STATUS_TONE[view.status]}>{IMPORT_STATUS_LABEL[view.status]}</Badge>
				<span className="text-[13px] text-fg">{STAGE_LABEL[view.stage]}</span>
				<span className="num text-[13px] text-muted">
					Elapsed <span data-testid="elapsed">{formatElapsed(elapsed)}</span>
				</span>
				<span className="text-xs text-muted">
					{view.source.kind === "server"
						? `From ${view.source.host}:${view.source.port} (${view.source.database})`
						: `${
								view.source.filename === null
									? "From a dump sent by the upload command"
									: `From the dump file ${view.source.filename}`
							} (${formatBytes(view.source.sizeBytes)})`}
				</span>
				<div className="ml-auto flex gap-2">
					{running ? (
						<Button
							variant="danger"
							size="sm"
							loading={cancel.isPending}
							onClick={() => void stop()}
						>
							Cancel import
						</Button>
					) : (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								void queryClient.invalidateQueries(trpc.database.importList.pathFilter());
								onDone();
							}}
						>
							Back
						</Button>
					)}
				</div>
			</div>
			{view.error ? (
				<FormAlert tone={view.status === "canceled" ? "warn" : "danger"}>{view.error}</FormAlert>
			) : null}
			{view.safetyBackup ? (
				<FormAlert tone="success">
					Safety backup of the target: <span className="num">{view.safetyBackup.path}</span> in the
					volume <span className="num">{view.safetyBackup.volume}</span> on the server.
				</FormAlert>
			) : null}
			<div
				role="log"
				aria-live="polite"
				aria-label="Import log"
				className="num max-h-80 min-h-24 overflow-auto rounded-lg border bg-surface-1 p-3 text-xs leading-relaxed text-muted"
			>
				{lines.length === 0 ? <p>Waiting for output.</p> : null}
				{lines.map((l) => (
					<div key={l.id} className="whitespace-pre-wrap break-all">
						{l.line}
					</div>
				))}
			</div>
			{view.verification ? (
				<VerificationTable v={view.verification} />
			) : view.status === "succeeded" ? (
				<FormAlert tone="warn">
					The comparison did not run. The data was copied; check the log above.
				</FormAlert>
			) : null}
		</div>
	);
}

/* ----------------------------------------------------------------- history */

function History({ databaseId, onOpen }: { databaseId: string; onOpen: (id: string) => void }) {
	const trpc = useTRPC();
	const list = useQuery(trpc.database.importList.queryOptions({ id: databaseId }));
	if (list.isPending) return <Skeleton className="h-16 w-full" aria-busy="true" />;
	if (list.isError) {
		return (
			<ErrorState
				title="Could not load past imports"
				error={list.error}
				onRetry={() => void list.refetch()}
			/>
		);
	}
	if (list.data.length === 0) {
		return <p className="text-xs text-muted">No imports into this database yet.</p>;
	}
	return (
		<ul
			className="flex flex-col divide-y divide-line-faint rounded-lg border"
			aria-label="Past imports"
		>
			{list.data.map((i) => (
				<li key={i.id} className="flex items-center gap-3 px-3 py-2 text-[13px]">
					<Badge tone={IMPORT_STATUS_TONE[i.status]}>{IMPORT_STATUS_LABEL[i.status]}</Badge>
					<span className="min-w-0 flex-1 truncate text-fg">
						{ENGINE_LABEL[i.source.engine as EngineId]}{" "}
						{i.source.kind === "server"
							? `${i.source.version} from ${i.source.host}`
							: i.source.filename === null
								? "dump from the upload command"
								: `dump file ${i.source.filename}`}
					</span>
					<span className="text-xs text-muted">{relativeTime(i.startedAt)}</span>
					<Button variant="ghost" size="sm" onClick={() => onOpen(i.id)}>
						View
					</Button>
				</li>
			))}
		</ul>
	);
}

/* ------------------------------------------------------------------- panel */

type Step = { kind: "form" } | { kind: "run"; importId: string };

/** Import from a running server: describe it, test the connection, then choose the options and start. */
function ServerImport({
	databaseId,
	databaseName,
	allowed,
	choice,
	onStarted,
}: {
	databaseId: string;
	databaseName: string;
	/** Whether this user may test a connection and start an import at all. */
	allowed: boolean;
	choice: React.ReactNode;
	onStarted: (importId: string) => void;
}) {
	const trpc = useTRPC();
	const probe = useMutation(trpc.database.importProbe.mutationOptions());
	const start = useMutation(trpc.database.importStart.mutationOptions());
	const [form, setForm] = useState<ImportFormState>(EMPTY_IMPORT_FORM);
	const [result, setResult] = useState<ProbeResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const problem = sourceProblem(form);

	function edit(next: ImportFormState) {
		setForm(next);
		setResult(null);
		setError(null);
	}

	async function test() {
		setError(null);
		setResult(null);
		try {
			setResult(await probe.mutateAsync({ id: databaseId, source: toSourceInput(form) }));
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	async function begin(choices: ImportChoices) {
		setError(null);
		try {
			const started = await start.mutateAsync({
				id: databaseId,
				source: toSourceInput(form),
				...choices,
			});
			onStarted(started.id);
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	return (
		<>
			<SourceSection choice={choice}>
				<SourceForm form={form} onChange={edit} disabled={probe.isPending} />
				{error ? <FormAlert>{error}</FormAlert> : null}
				{problem && (form.url !== "" || form.host !== "") ? (
					<p role="note" className="text-xs text-muted">
						{problem}
					</p>
				) : null}
				<div>
					<Button
						variant="secondary"
						disabled={problem !== null || !allowed}
						loading={probe.isPending}
						loadingLabel="Testing"
						onClick={() => void test()}
					>
						Test connection
					</Button>
					{!allowed ? (
						<p role="note" className="mt-2 text-xs text-muted">
							Importing needs the service:update permission as well.
						</p>
					) : null}
				</div>
				{result ? <ProbeSummary probe={result} /> : null}
			</SourceSection>
			{result?.compatibility.ok ? (
				<ImportOptions
					databaseName={databaseName}
					allowed={allowed}
					starting={start.isPending}
					onStart={(choices) => void begin(choices)}
				/>
			) : null}
		</>
	);
}

function Wizard({
	databaseId,
	databaseName,
	engine,
}: {
	databaseId: string;
	databaseName: string;
	engine: EngineId;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const list = useQuery(trpc.database.importList.queryOptions({ id: databaseId }));
	const dump = useQuery({
		...trpc.database.importDump.queryOptions({ id: databaseId }),
		enabled: acceptsDump(engine),
	});
	const [step, setStep] = useState<Step | null>(null);
	const [chosen, setChosen] = useState<"server" | "dump" | null>(null);

	// A dump that is already there (sent by the upload command, or left from an earlier visit) opens its own view,
	// and discarding it does not switch the view back.
	const hasDump = dump.data != null;
	useEffect(() => {
		if (hasDump) setChosen((c) => c ?? "dump");
	}, [hasDump]);

	const running = list.data?.find((i) => i.status === "running");
	const current: Step =
		step ?? (running ? { kind: "run", importId: running.id } : { kind: "form" });

	if (current.kind === "run") {
		return (
			<div className="flex flex-col gap-8">
				<ImportProgress importId={current.importId} onDone={() => setStep({ kind: "form" })} />
			</div>
		);
	}

	const via = chosen ?? "server";
	const flow = {
		databaseId,
		databaseName,
		allowed: can("service:update"),
		choice: acceptsDump(engine) ? (
			<fieldset className="flex gap-2" aria-label="Where the data comes from">
				<Button
					variant={via === "server" ? "primary" : "secondary"}
					size="sm"
					aria-pressed={via === "server"}
					onClick={() => setChosen("server")}
				>
					From a running server
				</Button>
				<Button
					variant={via === "dump" ? "primary" : "secondary"}
					size="sm"
					aria-pressed={via === "dump"}
					onClick={() => setChosen("dump")}
				>
					From a dump file
				</Button>
			</fieldset>
		) : null,
		onStarted: (importId: string) => {
			void queryClient.invalidateQueries(trpc.database.importList.pathFilter());
			setStep({ kind: "run", importId });
		},
	};

	return (
		<div className="flex flex-col gap-10">
			{via === "dump" && acceptsDump(engine) ? (
				<DumpImport {...flow} engine={engine} />
			) : (
				<ServerImport {...flow} />
			)}

			<section className="flex flex-col gap-3" aria-labelledby="import-history">
				<h2 id="import-history" className="text-[14px] font-medium tracking-tight text-fg">
					Past imports
				</h2>
				<History databaseId={databaseId} onOpen={(id) => setStep({ kind: "run", importId: id })} />
			</section>
		</div>
	);
}

/** The "Import data" tab of a database: source, test connection, options, progress and history. */
export function ImportPanel({
	databaseId,
	databaseName,
	engine,
}: {
	databaseId: string;
	databaseName: string;
	engine: EngineId;
}) {
	return (
		<RequirePermission permission="database:import">
			<Wizard databaseId={databaseId} databaseName={databaseName} engine={engine} />
		</RequirePermission>
	);
}
