import { getLogger, scrubString } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { z } from "zod";
import { type OutboundFetch, outboundFetch } from "../../safe-fetch";
import { assertProviderHost } from "./providers";

const log = getLogger("dns-provider.cloudflare");

const API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 512 * 1024;
const MAX_MESSAGE = 160;

const Envelope = z.object({
	success: z.boolean(),
	errors: z.array(z.object({ message: z.string() })).optional(),
	result: z.unknown().optional(),
});

const ZoneBody = z.array(z.object({ id: z.string().min(1), name: z.string().min(1) }));
const RecordBody = z.object({
	id: z.string().min(1),
	type: z.string(),
	name: z.string(),
	content: z.string(),
	proxied: z.boolean().optional(),
});
export type CloudflareRecord = { id: string; type: string; content: string; proxied: boolean };

/**
 * The few Cloudflare calls automatic DNS needs. Every request goes through the SSRF-guarded client to api.cloudflare.com
 * over https with a timeout and a size cap, and every failure comes back as an `AppError` whose text carries no token:
 * messages are fixed sentences, or Cloudflare's own error text cut short and scrubbed. There is no call that deletes.
 */
export class CloudflareApi {
	constructor(
		private readonly token: string,
		private readonly fetcher: OutboundFetch = outboundFetch,
	) {}

	private async call(
		method: "GET" | "POST" | "PATCH",
		path: string,
		opts: { query?: Record<string, string>; body?: Record<string, unknown> } = {},
	): Promise<unknown> {
		const url = new URL(`${API}${path}`);
		for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
		assertProviderHost("cloudflare", url);
		let res: Awaited<ReturnType<OutboundFetch>>;
		try {
			res = await this.fetcher({
				url,
				method,
				headers: {
					authorization: `Bearer ${this.token}`,
					accept: "application/json",
					...(opts.body ? { "content-type": "application/json" } : {}),
				},
				...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
				timeoutMs: TIMEOUT_MS,
				maxBytes: MAX_BYTES,
			});
		} catch (err) {
			log.warn(
				{ method, path, err: err instanceof AppError ? err.message : "transport" },
				"cloudflare request failed",
			);
			throw new AppError(
				"RUNTIME_ERROR",
				"Cloudflare could not be reached. Try again in a moment.",
			);
		}
		if (res.status === 401 || res.status === 403) {
			throw new AppError(
				"RUNTIME_ERROR",
				`Cloudflare rejected the token (HTTP ${res.status}). It needs Zone: DNS: Edit and Zone: Zone: Read for this zone.`,
			);
		}
		if (res.status === 429) {
			throw new AppError("RUNTIME_ERROR", "Cloudflare is limiting requests. Try again later.");
		}
		let json: unknown;
		try {
			json = JSON.parse(res.body);
		} catch {
			throw new AppError(
				"RUNTIME_ERROR",
				"Cloudflare answered with something that is not its API response.",
			);
		}
		const parsed = Envelope.safeParse(json);
		if (!parsed.success) {
			throw new AppError(
				"RUNTIME_ERROR",
				"Cloudflare answered with something that is not its API response.",
			);
		}
		if (res.status < 200 || res.status >= 300 || !parsed.data.success) {
			const said = parsed.data.errors?.[0]?.message;
			throw new AppError(
				"RUNTIME_ERROR",
				said
					? `Cloudflare refused the request: ${scrubString(said).slice(0, MAX_MESSAGE)}`
					: `Cloudflare answered with HTTP ${res.status}.`,
			);
		}
		return parsed.data.result;
	}

	/** The zone of exactly this name that the token can see, or null. */
	async zone(name: string): Promise<{ id: string; name: string } | null> {
		const result = ZoneBody.safeParse(await this.call("GET", "/zones", { query: { name } }));
		if (!result.success) {
			throw new AppError(
				"RUNTIME_ERROR",
				"Cloudflare answered with something that is not its API response.",
			);
		}
		return result.data.find((z) => z.name.toLowerCase() === name) ?? null;
	}

	/** Every record on exactly this name, of any type, so a CNAME or AAAA next to the A record is seen. */
	async recordsNamed(zoneId: string, name: string): Promise<CloudflareRecord[]> {
		const result = z.array(RecordBody).safeParse(
			await this.call("GET", `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
				query: { name, per_page: "100" },
			}),
		);
		if (!result.success) {
			throw new AppError(
				"RUNTIME_ERROR",
				"Cloudflare answered with something that is not its API response.",
			);
		}
		return result.data
			.filter((r) => r.name.toLowerCase() === name)
			.map((r) => ({
				id: r.id,
				type: r.type.toUpperCase(),
				content: r.content,
				proxied: r.proxied === true,
			}));
	}

	async createA(
		zoneId: string,
		record: { name: string; content: string; proxied: boolean; comment: string },
	): Promise<void> {
		await this.call("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
			body: { type: "A", ttl: 1, ...record },
		});
	}

	/** Point an existing A record at a new address. The proxied flag, the TTL and the comment stay as they are. */
	async setContent(zoneId: string, recordId: string, content: string): Promise<void> {
		await this.call(
			"PATCH",
			`/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
			{ body: { content } },
		);
	}
}
