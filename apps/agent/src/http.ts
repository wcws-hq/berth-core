import { request } from "node:https";
import { errorMessage, truncate } from "./util";

const MAX_RESPONSE_BYTES = 64 * 1024;

class HttpRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HttpRequestError";
	}
}

export type TlsClientOptions = {
	/** The only CA trusted for the server; system roots are not consulted. */
	ca: string;
	/** Client certificate and key, for endpoints authenticated by mTLS. */
	cert?: string;
	key?: string;
};

/** POST a JSON body over verified TLS and return status and text. Never follows redirects. */
export function postJson(
	url: URL,
	body: string,
	tls: TlsClientOptions,
	timeoutMs: number,
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			url,
			{
				method: "POST",
				ca: tls.ca,
				cert: tls.cert,
				key: tls.key,
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
				agent: false,
				timeout: timeoutMs,
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
					accept: "application/json",
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > MAX_RESPONSE_BYTES) {
						req.destroy(new HttpRequestError("the response is too large"));
						return;
					}
					chunks.push(chunk);
				});
				res.once("end", () =>
					resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
				);
				res.once("error", reject);
			},
		);
		req.once("timeout", () => req.destroy(new HttpRequestError("the request timed out")));
		req.once("error", (e) =>
			reject(e instanceof HttpRequestError ? e : new HttpRequestError(errorMessage(e))),
		);
		req.end(body);
	});
}

/** The human-readable message of a JSON error body, if it has one. */
export function serverMessage(text: string): string | undefined {
	try {
		const json: unknown = JSON.parse(text);
		if (typeof json !== "object" || json === null) return undefined;
		const direct = "message" in json ? json.message : undefined;
		const nested =
			"error" in json &&
			typeof json.error === "object" &&
			json.error !== null &&
			"message" in json.error
				? json.error.message
				: undefined;
		const msg = typeof direct === "string" ? direct : nested;
		return typeof msg === "string" ? truncate(msg, 200) : undefined;
	} catch {
		return undefined;
	}
}
