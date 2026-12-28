import { Readable } from "node:stream";
import { collect, type FakeRuntime } from "./fake-runtime";

const DUMP_TOOLS = new Set(["pg_dump", "mysqldump", "mariadb-dump", "mongodump"]);

type ExecRecord = { argv: string[]; env: Record<string, string>; stdin?: Buffer };

export type DbFakeOptions = {
	/** Bytes the dump tool prints. */
	dump?: Buffer;
	dumpExit?: number;
	dumpStderr?: string;
	/** Fail the dump after this many bytes were already written to stdout. */
	dumpFailsAfter?: number;
	restoreExit?: number;
	restoreStderr?: string;
	chunkSize?: number;
};

export type DbFake = {
	dumps: ExecRecord[];
	restores: ExecRecord[];
	/** What each restore command received on stdin. */
	restored: Buffer[];
};

/** Teaches a FakeRuntime to behave like a database container for backup tests. */
export function wireDatabase(runtime: FakeRuntime, opts: DbFakeOptions = {}): DbFake {
	const fake: DbFake = { dumps: [], restores: [], restored: [] };
	const chunkSize = opts.chunkSize ?? 64 * 1024;

	runtime.execStreamImpl = async (_ref, command, execOpts) => {
		const record: ExecRecord = {
			argv: command,
			env: execOpts?.env ?? {},
			stdin: Buffer.isBuffer(execOpts?.stdin) ? execOpts.stdin : undefined,
		};
		const tool = command[0] ?? "";
		if (DUMP_TOOLS.has(tool)) {
			fake.dumps.push(record);
			const dump = opts.dump ?? Buffer.from("-- empty dump\n");
			const limit = opts.dumpFailsAfter ?? dump.length;
			return {
				stdout: Readable.from(
					(async function* () {
						for (let i = 0; i < Math.min(limit, dump.length); i += chunkSize) {
							yield dump.subarray(i, Math.min(i + chunkSize, limit, dump.length));
							await new Promise((r) => setImmediate(r));
						}
					})(),
					{ objectMode: false },
				),
				wait: async () => ({ exitCode: opts.dumpExit ?? 0, stderr: opts.dumpStderr ?? "" }),
			};
		}
		fake.restores.push(record);
		const received = collect(execOpts?.stdin);
		received.catch(() => undefined);
		return {
			stdout: Readable.from([]),
			wait: async () => {
				fake.restored.push(await received);
				return { exitCode: opts.restoreExit ?? 0, stderr: opts.restoreStderr ?? "" };
			},
		};
	};
	return fake;
}
