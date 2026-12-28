import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Upload = { bucket: string; key: string; parts: Map<number, Buffer> };

/** A small in-process S3 (path-style): single and multipart PUT, GET, DELETE, abort. Does not verify signatures. */
export class FakeS3 {
	readonly objects = new Map<string, Buffer>();
	readonly aborted: string[] = [];
	readonly requests: Array<{ method: string; path: string; authorization: string | undefined }> =
		[];
	completedMultipart = 0;
	private readonly uploads = new Map<string, Upload>();
	private nextUpload = 1;

	private constructor(
		private readonly server: Server,
		readonly port: number,
	) {
		server.on("request", (req, res) => void this.handle(req, res));
	}

	static async start(): Promise<FakeS3> {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return new FakeS3(server, (server.address() as AddressInfo).port);
	}

	get endpoint(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	get openUploads(): number {
		return this.uploads.size;
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", this.endpoint);
		this.requests.push({
			method: req.method ?? "",
			path: url.pathname + url.search,
			authorization: req.headers.authorization,
		});
		const [, bucket = "", ...rest] = url.pathname.split("/");
		const key = rest.map(decodeURIComponent).join("/");
		const body = await readBody(req);
		const uploadId = url.searchParams.get("uploadId");

		if (req.method === "POST" && url.searchParams.has("uploads")) {
			const id = `up-${this.nextUpload++}`;
			this.uploads.set(id, { bucket, key, parts: new Map() });
			return xml(
				res,
				200,
				`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
			);
		}
		if (req.method === "PUT" && uploadId && url.searchParams.has("partNumber")) {
			const upload = this.uploads.get(uploadId);
			if (!upload) return xml(res, 404, "<Error><Code>NoSuchUpload</Code></Error>");
			const n = Number(url.searchParams.get("partNumber"));
			upload.parts.set(n, body);
			res.writeHead(200, { etag: `"part-${n}"` }).end();
			return;
		}
		if (req.method === "POST" && uploadId) {
			const upload = this.uploads.get(uploadId);
			if (!upload) return xml(res, 404, "<Error><Code>NoSuchUpload</Code></Error>");
			const ordered = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, buf]) => buf);
			this.objects.set(`${upload.bucket}/${upload.key}`, Buffer.concat(ordered));
			this.uploads.delete(uploadId);
			this.completedMultipart++;
			return xml(
				res,
				200,
				`<CompleteMultipartUploadResult><Bucket>${upload.bucket}</Bucket><Key>${upload.key}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`,
			);
		}
		if (req.method === "DELETE" && uploadId) {
			this.uploads.delete(uploadId);
			this.aborted.push(uploadId);
			res.writeHead(204).end();
			return;
		}
		if (req.method === "DELETE") {
			this.objects.delete(`${bucket}/${key}`);
			res.writeHead(204).end();
			return;
		}
		if (req.method === "PUT") {
			this.objects.set(`${bucket}/${key}`, body);
			res.writeHead(200, { etag: '"single"' }).end();
			return;
		}
		if (req.method === "GET") {
			const object = this.objects.get(`${bucket}/${key}`);
			if (!object)
				return xml(
					res,
					404,
					`<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${key}</Key></Error>`,
				);
			res
				.writeHead(200, {
					"content-length": object.length,
					"content-type": "application/octet-stream",
					etag: '"x"',
				})
				.end(object);
			return;
		}
		res.writeHead(405).end();
	}
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

function xml(res: ServerResponse, status: number, body: string): void {
	res
		.writeHead(status, { "content-type": "application/xml" })
		.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
}
