import { createHmac } from "node:crypto";
import type { DeliveryMessage } from "@wcws/db";
import { scrubString } from "@wcws/logger";
import { AppError, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from "@wcws/shared";
import { outboundFetch, SERVER_UNREACHABLE } from "../../safe-fetch";
import { assertTargetAllowed, type ChannelSettings, secretsOf, targetHost } from "./channels";
import { MailError, sendMail } from "./smtp";

/** The result of one delivery attempt. Never thrown: the worker reads it to decide on a retry. */
export type SendOutcome =
	| { ok: true }
	| { ok: false; retryable: boolean; error: string; retryAfterMs: number | null };

export type SendInput = {
	settings: ChannelSettings;
	/** The host the stored credentials were created for. */
	boundHost: string;
	/** Organization policy `allowPrivateNotificationTargets`. */
	allowPrivate: boolean;
	message: DeliveryMessage;
	event: string;
	deliveryId: string;
	now: Date;
};

const SEND_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const MAX_ERROR_CHARS = 400;
/** How much of a failed answer is kept in the delivery history. */
const MAX_RESPONSE_SNIPPET = 200;

const clip = (text: string, max: number): string =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** Remove every known secret of the channel, then credential shapes, from text that is stored or logged. */
export function redact(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) {
		if (secret.length >= 4) out = out.split(secret).join("[redacted]");
	}
	return scrubString(out);
}

type Prepared = { url: URL; headers: Record<string, string>; body: string };

const json = (body: unknown): { body: string; headers: Record<string, string> } => ({
	body: JSON.stringify(body),
	headers: { "content-type": "application/json" },
});

const withLink = (message: DeliveryMessage): string =>
	message.link ? `${message.text}\n${message.link}` : message.text;

const isFailure = (event: string): boolean =>
	event.endsWith(".failed") || event === "service.unhealthy";

/** The provider specific request for one message. No network access happens here. */
function prepareRequest(
	settings: ChannelSettings,
	input: Pick<SendInput, "message" | "event" | "deliveryId" | "now">,
): Prepared | null {
	const { message, event } = input;
	switch (settings.kind) {
		case "slack": {
			const text = clip(
				`*${message.title}*\n${message.text}${message.link ? `\n<${message.link}|Open in Berth>` : ""}`,
				3000,
			);
			return { url: new URL(settings.webhookUrl), ...json({ text }) };
		}
		case "discord": {
			const content = clip(`**${message.title}**\n${withLink(message)}`, 2000);
			// No mention can ever be triggered from event text (service names are user controlled).
			return {
				url: new URL(settings.webhookUrl),
				...json({ content, allowed_mentions: { parse: [] } }),
			};
		}
		case "teams": {
			const card = {
				type: "message",
				attachments: [
					{
						contentType: "application/vnd.microsoft.card.adaptive",
						content: {
							$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
							type: "AdaptiveCard",
							version: "1.4",
							body: [
								{ type: "TextBlock", text: message.title, weight: "Bolder", wrap: true },
								{ type: "TextBlock", text: clip(message.text, 3000), wrap: true },
							],
							...(message.link
								? {
										actions: [
											{ type: "Action.OpenUrl", title: "Open in Berth", url: message.link },
										],
									}
								: {}),
						},
					},
				],
			};
			return { url: new URL(settings.webhookUrl), ...json(card) };
		}
		case "telegram": {
			const text = clip(`${message.title}\n${withLink(message)}`, 4096);
			return {
				url: new URL(`https://api.telegram.org/bot${settings.botToken}/sendMessage`),
				...json({ chat_id: settings.chatId, text, disable_web_page_preview: true }),
			};
		}
		case "gotify":
			return {
				url: new URL(`${settings.baseUrl}/message`),
				...json({
					title: clip(message.title, 200),
					message: clip(withLink(message), 4000),
					priority: isFailure(event) ? 8 : 5,
				}),
				// A header, not the query string: query strings end up in proxy logs.
				headers: { "content-type": "application/json", "x-gotify-key": settings.token },
			};
		case "ntfy": {
			const body = {
				topic: settings.topic,
				title: clip(message.title, 250),
				message: clip(message.text, 4000),
				priority: isFailure(event) ? 4 : 3,
				...(message.link ? { click: message.link } : {}),
			};
			return {
				url: new URL(`${settings.baseUrl}/`),
				body: JSON.stringify(body),
				headers: {
					"content-type": "application/json",
					...(settings.token ? { authorization: `Bearer ${settings.token}` } : {}),
				},
			};
		}
		case "webhook": {
			const timestamp = String(Math.floor(input.now.getTime() / 1000));
			const body = JSON.stringify({
				id: input.deliveryId,
				event,
				title: message.title,
				text: message.text,
				link: message.link,
				fields: message.fields,
				createdAt: input.now.toISOString(),
			});
			return {
				url: new URL(settings.url),
				body,
				headers: {
					"content-type": "application/json",
					[WEBHOOK_TIMESTAMP_HEADER]: timestamp,
					[WEBHOOK_SIGNATURE_HEADER]: signWebhook(settings.secret, timestamp, body),
				},
			};
		}
		case "email":
			return null;
	}
}

/** `sha256=<hex>` of HMAC-SHA256 over `<timestamp>.<body>`; a receiver recomputes it from the raw body. */
function signWebhook(secret: string, timestamp: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

const retryAfterMs = (value: string | string[] | undefined): number | null => {
	const raw = Array.isArray(value) ? value[0] : value;
	if (raw === undefined || !/^\d{1,6}$/.test(raw)) return null;
	return Math.min(Number(raw) * 1000, MAX_RETRY_AFTER_MS);
};

const isRetryableStatus = (status: number): boolean =>
	status === 408 || status === 425 || status === 429 || status >= 500;

/**
 * Deliver one message. Every request goes through the SSRF guard (`outboundFetch`, or the nodemailer path for
 * email, which resolves and pins the address itself); a channel's credentials are only sent to the host they
 * were created for. Failures come back as an outcome whose text has the channel's secrets removed.
 */
export async function sendNotification(input: SendInput): Promise<SendOutcome> {
	const { settings } = input;
	const secrets = secretsOf(settings);
	const failed = (
		retryable: boolean,
		text: string,
		retryAfter: number | null = null,
	): SendOutcome => ({
		ok: false,
		retryable,
		error: clip(redact(text, secrets), MAX_ERROR_CHARS),
		retryAfterMs: retryAfter,
	});
	if (targetHost(settings) !== input.boundHost) {
		return failed(
			false,
			"The stored credentials belong to a different host than this channel now points at. Nothing was sent.",
		);
	}
	try {
		assertTargetAllowed(settings, input.allowPrivate);
		if (settings.kind === "email") {
			const body = withLink(input.message);
			await sendMail(settings, input.message.title, body, input.allowPrivate);
			return { ok: true };
		}
		const request = prepareRequest(settings, input);
		if (!request) return failed(false, "This channel type cannot be sent over HTTP.");
		const selfHosted =
			settings.kind === "gotify" || settings.kind === "ntfy" || settings.kind === "webhook";
		const response = await outboundFetch({
			url: request.url,
			method: "POST",
			headers: request.headers,
			body: request.body,
			timeoutMs: SEND_TIMEOUT_MS,
			maxBytes: MAX_RESPONSE_BYTES,
			allowPrivate: selfHosted && input.allowPrivate,
		});
		if (response.status >= 200 && response.status < 300) return { ok: true };
		// Only the status and a short, redacted start of the answer are kept, and nothing of it when the channel may point at a
		// private address (`allowPrivate`): the history is readable by more people than the network behind that address, so
		// a reply must not become a way to read an internal service. Redaction comes first, then the cut.
		const mayBePrivate = selfHosted && input.allowPrivate;
		const snippet = mayBePrivate
			? ""
			: redact(response.body.replace(/\s+/g, " ").trim(), secrets).slice(0, MAX_RESPONSE_SNIPPET);
		return failed(
			isRetryableStatus(response.status),
			`The service answered HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
			retryAfterMs(response.headers["retry-after"]),
		);
	} catch (e) {
		if (e instanceof MailError) return failed(e.retryable, e.message);
		if (e instanceof AppError) return failed(e.message === SERVER_UNREACHABLE, e.message);
		return failed(false, "The message could not be sent.");
	}
}
