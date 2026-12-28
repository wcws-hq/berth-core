/** What the server said to one request. `status` is 0 when no answer arrived. */
interface DumpAnswer {
	status: number;
	body: unknown;
}

/** How requests leave the browser. Tests pass their own, so the part loop runs without a network. */
export interface DumpTransport {
	send(
		method: "PUT" | "POST",
		url: string,
		body: Blob | null,
		onSent: (bytes: number) => void,
	): Promise<DumpAnswer>;
	pause(ms: number): Promise<void>;
}

const PART_RETRIES = 3;
const RETRY_PAUSE_MS = 1000;
const COMPLETE_PAUSE_MS = 3000;
const COMPLETE_WAIT_MS = 120_000;
/** Answers that will be the same on every further try. */
const FINAL = new Set([401, 413, 415, 507]);

function field<T extends "string" | "number">(body: unknown, key: string, type: T) {
	const value = typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined;
	return (typeof value === type ? value : null) as (T extends "string" ? string : number) | null;
}

function refusal(answer: DumpAnswer): Error {
	return new Error(
		field(answer.body, "error", "string") ??
			(answer.status === 0
				? "The connection to Berth was lost. Check the network and upload the file again."
				: `The upload failed (status ${answer.status}).`),
	);
}

/**
 * Sends `file` to `path` in parts of `partBytes`, in order, then asks the server to check it. A part that fails is
 * sent again up to three times; when the server says where its stored bytes end, the upload goes on from there.
 * `onProgress` gets the bytes sent so far. Rejects with an error that carries the server's own words.
 */
export async function uploadDump(
	file: Blob,
	to: { path: string; partBytes: number },
	transport: DumpTransport,
	onProgress: (sent: number) => void,
): Promise<void> {
	let offset = 0;
	let failures = 0;
	while (offset < file.size) {
		const start = offset;
		const answer = await transport.send(
			"PUT",
			`${to.path}?offset=${start}`,
			file.slice(start, start + to.partBytes),
			(bytes) => onProgress(start + bytes),
		);
		const received = field(answer.body, "received", "number");
		if (answer.status === 200 && received !== null) {
			offset = received;
			failures = 0;
		} else if (FINAL.has(answer.status)) {
			throw refusal(answer);
		} else if (answer.status === 409 && received !== null && received !== start) {
			offset = received;
		} else {
			failures += 1;
			if (failures > PART_RETRIES) throw refusal(answer);
			await transport.pause(RETRY_PAUSE_MS * failures);
		}
		onProgress(Math.min(offset, file.size));
	}
	for (let waited = 0; ; waited += COMPLETE_PAUSE_MS) {
		const answer = await transport.send("POST", `${to.path}/complete`, null, () => {});
		if (answer.status === 200) return;
		if (answer.status !== 409 || waited >= COMPLETE_WAIT_MS) throw refusal(answer);
		await transport.pause(COMPLETE_PAUSE_MS);
	}
}

function parseBody(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Requests with the upload token of one dump, stopped by `signal`. XMLHttpRequest is used because it is the only
 * browser API that reports how many request bytes have been sent. Once `signal` aborts, every call rejects.
 */
export function browserTransport(token: string, signal: AbortSignal): DumpTransport {
	const cancelled = () => new Error("The upload was cancelled.");
	return {
		send(method, url, body, onSent) {
			const { promise, resolve, reject } = Promise.withResolvers<DumpAnswer>();
			if (signal.aborted) {
				reject(cancelled());
				return promise;
			}
			const xhr = new XMLHttpRequest();
			const abort = () => xhr.abort();
			signal.addEventListener("abort", abort, { once: true });
			xhr.open(method, url);
			xhr.responseType = "text";
			xhr.setRequestHeader("authorization", `Bearer ${token}`);
			if (body) xhr.setRequestHeader("content-type", "application/octet-stream");
			xhr.upload.onprogress = (e) => onSent(e.loaded);
			xhr.onerror = () => resolve({ status: 0, body: null });
			xhr.ontimeout = () => resolve({ status: 0, body: null });
			xhr.onabort = () => reject(cancelled());
			xhr.onload = () => resolve({ status: xhr.status, body: parseBody(xhr.responseText) });
			xhr.onloadend = () => signal.removeEventListener("abort", abort);
			xhr.send(body);
			return promise;
		},
		pause(ms) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			if (signal.aborted) {
				reject(cancelled());
				return promise;
			}
			const stop = () => {
				clearTimeout(timer);
				reject(cancelled());
			};
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", stop);
				resolve();
			}, ms);
			signal.addEventListener("abort", stop, { once: true });
			return promise;
		},
	};
}
