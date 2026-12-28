import { X } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { CommandBlock } from "@/features/auth/CommandBlock";
import { FormAlert } from "@/features/org/shared-ui";
import { formatBytes } from "@/features/runtime/metrics-model";
import { absoluteTime } from "@/features/services/format";
import { UploadDropzone } from "@/features/uploads/UploadDropzone";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import {
	DUMP_ACCEPTED,
	DUMP_FORMAT_LABEL,
	DUMP_SIZE_LIMIT,
	DUMP_UPLOAD_HOURS,
	type DumpEngine,
	type DumpUploadTarget,
	dumpCommands,
	dumpFileProblem,
} from "./dump-model";
import { browserTransport, uploadDump } from "./dump-upload-client";
import { Fact, type ImportChoices, ImportOptions, SourceSection } from "./import-parts";

const POLL_MS = 2000;
const DUMP_FILE = { prompt: "Drop a dump file here", limit: DUMP_SIZE_LIMIT, label: "Dump file" };

/** The commands that send a dump from the old server, each with a copy button. */
function UploadCommands({ engine, target }: { engine: DumpEngine; target: DumpUploadTarget }) {
	const commands = dumpCommands(engine, target);
	return (
		<div className="flex max-w-3xl flex-col gap-3" data-testid="upload-commands">
			<p className="text-[13px] text-fg">
				Run these on the old server. Replace the words in capitals with your own values.
			</p>
			<p className="eyebrow">Get the upload script</p>
			<CommandBlock command={commands.fetch} />
			{commands.variants.map((v) => (
				<div key={v.label} className="flex flex-col gap-3">
					<p className="eyebrow">Dump and send: {v.label}</p>
					<CommandBlock command={v.command} />
				</div>
			))}
			<p className="text-xs leading-relaxed text-muted">
				Run one of the two dump commands. The token in it only lets this command upload a dump for
				this database. It stops working after {DUMP_UPLOAD_HOURS} hours or when the upload is
				complete.
			</p>
		</div>
	);
}

/** A file being sent from this tab. */
interface BrowserUpload {
	fileName: string;
	sent: number;
	total: number;
}

function UploadProgress({ upload, onCancel }: { upload: BrowserUpload; onCancel: () => void }) {
	const percent = Math.min(100, Math.floor((upload.sent / upload.total) * 100));
	const label =
		upload.sent >= upload.total
			? "Checking the file"
			: `${formatBytes(upload.sent)} of ${formatBytes(upload.total)}`;
	return (
		<div className="flex max-w-xl flex-col gap-2 rounded-lg border px-4 py-4">
			<div className="flex items-center justify-between gap-3 text-[13px]">
				<span className="num min-w-0 truncate text-fg">{upload.fileName}</span>
				<span className="num shrink-0 text-muted">{percent}%</span>
			</div>
			<div
				role="progressbar"
				aria-label="Upload progress"
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={percent}
				aria-valuetext={label}
				className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]"
			>
				<div
					className="h-full rounded-full bg-accent transition-[width] duration-150 ease-out"
					style={{ width: `${percent}%` }}
				/>
			</div>
			<div className="flex items-center justify-between gap-3">
				<span role="status" aria-live="polite" className="num text-xs text-muted">
					{label}
				</span>
				<Button
					size="sm"
					variant="ghost"
					leadingIcon={<X className="size-3.5" />}
					onClick={onCancel}
				>
					Cancel
				</Button>
			</div>
		</div>
	);
}

/**
 * Import from a dump file: upload one from the browser or send it from the old server with a command, then choose
 * the options and start. A database holds one dump at a time; the server says what is there.
 */
export function DumpImport({
	databaseId,
	databaseName,
	engine,
	allowed,
	choice,
	onStarted,
}: {
	databaseId: string;
	databaseName: string;
	engine: DumpEngine;
	/** Whether this user may upload a dump and start an import at all. */
	allowed: boolean;
	choice: React.ReactNode;
	onStarted: (importId: string) => void;
}) {
	const trpc = useTRPC();
	const [upload, setUpload] = useState<BrowserUpload | null>(null);
	const [ticket, setTicket] = useState<(DumpUploadTarget & { dumpId: string }) | null>(null);
	const [error, setError] = useState<string | null>(null);
	const sending = useRef<AbortController | null>(null);
	const dump = useQuery({
		...trpc.database.importDump.queryOptions({ id: databaseId }),
		refetchInterval: (q) =>
			upload === null && q.state.data?.status === "uploading" ? POLL_MS : false,
	});
	const create = useMutation(trpc.database.importDumpCreate.mutationOptions());
	const discard = useMutation(trpc.database.importDumpDelete.mutationOptions());
	const start = useMutation(trpc.database.importDumpStart.mutationOptions());

	useEffect(() => () => sending.current?.abort(), []);

	async function send(file: File) {
		const problem = dumpFileProblem(file);
		setError(problem);
		if (problem) return;
		const abort = new AbortController();
		sending.current = abort;
		setUpload({ fileName: file.name, sent: 0, total: file.size });
		let opened = false;
		try {
			const made = await create.mutateAsync({ id: databaseId, filename: file.name });
			opened = true;
			await uploadDump(
				file,
				{ path: new URL(made.uploadUrl).pathname, partBytes: made.partBytes },
				browserTransport(made.token, abort.signal),
				(sent) => setUpload({ fileName: file.name, sent, total: file.size }),
			);
		} catch (e) {
			const cancelled = abort.signal.aborted;
			if (!cancelled) setError(apiError(e).message);
			if (opened) {
				// A dump that stopped halfway cannot be continued from here, so it is not left behind.
				try {
					await discard.mutateAsync({ id: databaseId });
				} catch (d) {
					if (cancelled) setError(apiError(d).message);
				}
			}
		} finally {
			sending.current = null;
			await dump.refetch();
			setUpload(null);
		}
	}

	async function getCommand() {
		setError(null);
		try {
			const made = await create.mutateAsync({ id: databaseId });
			setTicket({
				dumpId: made.dump.id,
				scriptUrl: made.scriptUrl,
				uploadUrl: made.uploadUrl,
				token: made.token,
			});
			await dump.refetch();
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	async function discardDump() {
		setError(null);
		try {
			await discard.mutateAsync({ id: databaseId });
			setTicket(null);
			await dump.refetch();
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	async function begin(dumpId: string, choices: ImportChoices) {
		setError(null);
		try {
			const started = await start.mutateAsync({ id: databaseId, dumpId, ...choices });
			onStarted(started.id);
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	const discardButton = (
		<Button
			variant="secondary"
			size="sm"
			disabled={!allowed}
			loading={discard.isPending}
			onClick={() => void discardDump()}
		>
			Discard
		</Button>
	);
	const data = dump.data;
	const ready = upload === null && data?.status === "ready";

	let body: React.ReactNode;
	if (upload) {
		body = <UploadProgress upload={upload} onCancel={() => sending.current?.abort()} />;
	} else if (dump.isPending) {
		body = <Skeleton className="h-32 w-full max-w-xl" aria-busy="true" />;
	} else if (dump.isError) {
		body = (
			<ErrorState
				title="Could not load the dump file"
				error={dump.error}
				onRetry={() => void dump.refetch()}
			/>
		);
	} else if (!data) {
		body = (
			<>
				<div className="flex max-w-xl flex-col gap-2">
					<UploadDropzone onFile={(f) => void send(f)} disabled={!allowed} file={DUMP_FILE} />
					<p className="text-xs leading-relaxed text-muted">
						{DUMP_ACCEPTED[engine]}
						{engine === "postgres" ? (
							<>
								{" "}
								Make a plain SQL dump with <span className="num">--no-owner --no-privileges</span>{" "}
								so it does not depend on the roles of the old server.
							</>
						) : null}
					</p>
				</div>
				<div className="flex flex-col items-start gap-2">
					<h3 className="text-[13px] font-medium text-fg">
						Or send it straight from the old server
					</h3>
					<p className="max-w-xl text-xs leading-relaxed text-muted">
						Berth gives you a command to run there. It dumps the database and sends the dump here,
						without a file in between.
					</p>
					<Button
						variant="secondary"
						disabled={!allowed}
						loading={create.isPending}
						onClick={() => void getCommand()}
					>
						Get the upload command
					</Button>
					{!allowed ? (
						<p role="note" className="text-xs text-muted">
							Importing needs the service:update permission as well.
						</p>
					) : null}
				</div>
			</>
		);
	} else if (data.status === "uploading") {
		body = (
			<>
				{ticket?.dumpId === data.id ? (
					<UploadCommands engine={engine} target={ticket} />
				) : (
					<p className="max-w-xl text-[13px] text-fg">
						An upload command was made for this database. It cannot be shown again. Discard the
						upload to get a new command or to upload a file.
					</p>
				)}
				<div className="flex flex-wrap items-center gap-3">
					<span role="status" aria-live="polite" className="text-[13px] text-muted">
						Waiting for the upload. <span className="num">{formatBytes(data.sizeBytes)}</span>{" "}
						received so far.
					</span>
					{discardButton}
				</div>
			</>
		);
	} else {
		body = (
			<div className="flex flex-wrap items-end gap-x-8 gap-y-4" data-testid="dump-ready">
				<dl className="grid grid-cols-2 gap-x-8 gap-y-4 sm:grid-cols-5">
					<Fact label="File">
						<span className="num break-all">{data.filename ?? "Sent by the upload command"}</span>
					</Fact>
					<Fact label="Format">{data.format ? DUMP_FORMAT_LABEL[data.format] : "Unknown"}</Fact>
					<Fact label="Size">
						<span className="num">{formatBytes(data.sizeBytes)}</span>
					</Fact>
					<Fact label="SHA-256">
						<span className="num" title={data.sha256 ?? undefined}>
							{data.sha256 ? data.sha256.slice(0, 12) : "Unknown"}
						</span>
					</Fact>
					<Fact label="Kept until">{absoluteTime(data.expiresAt)}</Fact>
				</dl>
				{discardButton}
			</div>
		);
	}

	return (
		<>
			<SourceSection choice={choice}>
				{body}
				{error ? <FormAlert>{error}</FormAlert> : null}
			</SourceSection>
			{ready ? (
				<ImportOptions
					databaseName={databaseName}
					allowed={allowed}
					starting={start.isPending}
					onStart={(choices) => void begin(data.id, choices)}
				/>
			) : null}
		</>
	);
}
