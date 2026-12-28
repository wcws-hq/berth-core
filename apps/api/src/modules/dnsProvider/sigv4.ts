import { createHash, createHmac } from "node:crypto";

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer =>
	createHmac("sha256", key).update(data).digest();

/** RFC 3986 percent-encoding as AWS wants it: everything but unreserved characters. */
const encode = (value: string): string =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);

export type SigV4Input = {
	method: "GET" | "POST";
	url: URL;
	accessKeyId: string;
	secretAccessKey: string;
	region: string;
	service: string;
	now: Date;
	body?: string;
};

/**
 * AWS Signature Version 4 for a request that signs only `host` and `x-amz-date`. Returns the two headers to send
 * (`x-amz-date` and `authorization`). The secret key is only used to derive the signing key and is never returned.
 */
export function signRequestV4(input: SigV4Input): { "x-amz-date": string; authorization: string } {
	const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const dateStamp = amzDate.slice(0, 8);
	const query = [...input.url.searchParams.entries()]
		.map(([k, v]) => [encode(k), encode(v)] as const)
		.sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1))
		.map(([k, v]) => `${k}=${v}`)
		.join("&");
	const headers: Record<string, string> = { host: input.url.host, "x-amz-date": amzDate };
	const names = Object.keys(headers).sort();
	const canonicalRequest = [
		input.method,
		input.url.pathname,
		query,
		`${names.map((n) => `${n}:${headers[n]}\n`).join("")}`,
		names.join(";"),
		sha256Hex(input.body ?? ""),
	].join("\n");
	const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
	const signingKey = hmac(
		hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, dateStamp), input.region), input.service),
		"aws4_request",
	);
	const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
	return {
		"x-amz-date": amzDate,
		authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
	};
}
