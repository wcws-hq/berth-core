import { type Database, deploymentLog } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";

const log = getLogger("deploy.log");

const MAX_LINE = 8192;
const FLUSH_LINES = 100;
const FLUSH_MS = 250;
/** Secret values shorter than this are not redacted: they would mangle ordinary words. */
const MIN_REDACT_LENGTH = 3;
/** Most that one deployment may store. A normal build is a few thousand lines. */
const MAX_LOG_LINES = 200_000;
const MAX_LOG_BYTES = 32 * 1024 * 1024;

type Stream = "stdout" | "stderr" | "system";
type Pending = { ts: Date; stream: Stream; line: string };

/**
 * Append-only writer for one deployment's log. Every line is scrubbed for credential-shaped text and
 * for the exact secret values of this deployment before it is stored. Lines are batched, and the
 * batches are written strictly in order.
 */
export class DeploymentLog {
	private buffer: Pending[] = [];
	private timer: NodeJS.Timeout | null = null;
	private chain: Promise<void> = Promise.resolve();
	private secrets: string[] = [];
	private lines = 0;
	private bytes = 0;
	private capped = false;

	constructor(
		private readonly db: Database,
		private readonly organizationId: string,
		private readonly deploymentId: string,
	) {}

	/**
	 * Register values that must never appear in a log line, longest first so substrings do not leak. Short values are
	 * skipped (they would mangle ordinary words) unless `anyLength` says the caller knows they are secrets.
	 */
	redact(values: Iterable<string>, opts: { anyLength?: boolean } = {}): void {
		const min = opts.anyLength ? 1 : MIN_REDACT_LENGTH;
		const next = new Set(this.secrets);
		for (const v of values) if (v.length >= min) next.add(v);
		this.secrets = [...next].sort((a, b) => b.length - a.length);
	}

	line(stream: Stream, text: string): void {
		if (this.capped) return;
		let clean = scrubString(text);
		for (const secret of this.secrets) clean = clean.split(secret).join("***");
		for (const part of clean.split(/\r?\n/)) {
			if (part.length === 0) continue;
			if (this.lines >= MAX_LOG_LINES || this.bytes >= MAX_LOG_BYTES) {
				// A build stuck in a loop must not fill the database: keep one notice and drop the rest.
				this.capped = true;
				this.buffer.push({
					ts: new Date(),
					stream: "system",
					line: `Log limit reached (${MAX_LOG_LINES} lines or ${MAX_LOG_BYTES / (1024 * 1024)} MiB). The rest of the output of this deployment is not stored.`,
				});
				break;
			}
			const stored = part.slice(0, MAX_LINE);
			this.lines++;
			this.bytes += stored.length;
			this.buffer.push({ ts: new Date(), stream, line: stored });
		}
		if (this.buffer.length >= FLUSH_LINES) void this.flush();
		else if (!this.timer && this.buffer.length > 0) {
			this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
			this.timer.unref();
		}
	}

	system(text: string): void {
		this.line("system", text);
	}

	/** Resolves once everything logged so far is stored. Never rejects: a failed write is logged and dropped. */
	flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		const batch = this.buffer;
		this.buffer = [];
		if (batch.length > 0) {
			this.chain = this.chain.then(async () => {
				try {
					await this.db.insert(deploymentLog).values(
						batch.map((b) => ({
							organizationId: this.organizationId,
							deploymentId: this.deploymentId,
							ts: b.ts,
							stream: b.stream,
							line: b.line,
						})),
					);
				} catch (err) {
					log.error(
						{ err, deploymentId: this.deploymentId, lines: batch.length },
						"could not store deployment log lines",
					);
				}
			});
		}
		return this.chain;
	}
}
