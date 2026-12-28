import { isIP } from "node:net";
import { createTransport } from "nodemailer";
import { resolveAllowed } from "../../safe-fetch";

/** What one SMTP delivery needs once the host has been resolved and checked. */
type MailJob = {
	/** The address the guard validated; the socket connects here, never to a second DNS answer. */
	address: string;
	port: number;
	/** Implicit TLS from the first byte (port 465 style). */
	secure: boolean;
	/** STARTTLS is mandatory: the message is not sent if the server does not offer it. */
	requireTLS: boolean;
	/** Plain text session, only reachable through the explicit "none" opt-in. */
	ignoreTLS: boolean;
	/** Name the certificate is checked against. Undefined for IP literals. */
	servername: string | undefined;
	auth: { user: string; pass: string } | undefined;
	from: string;
	to: string[];
	subject: string;
	text: string;
};

export type MailTransport = (job: MailJob) => Promise<void>;

const SMTP_TIMEOUT_MS = 10_000;

const nodemailerTransport: MailTransport = async (job) => {
	const transport = createTransport({
		host: job.address,
		port: job.port,
		secure: job.secure,
		requireTLS: job.requireTLS,
		ignoreTLS: job.ignoreTLS,
		...(job.auth ? { auth: job.auth } : {}),
		tls: {
			...(job.servername ? { servername: job.servername } : {}),
			minVersion: "TLSv1.2",
			rejectUnauthorized: true,
		},
		name: "wcws-control",
		connectionTimeout: SMTP_TIMEOUT_MS,
		greetingTimeout: SMTP_TIMEOUT_MS,
		socketTimeout: 2 * SMTP_TIMEOUT_MS,
		disableFileAccess: true,
		disableUrlAccess: true,
	});
	try {
		await transport.sendMail({ from: job.from, to: job.to, subject: job.subject, text: job.text });
	} finally {
		transport.close();
	}
};

let transportImpl: MailTransport = nodemailerTransport;

/** Replaced only by tests that need to observe a delivery; production always uses nodemailer. */
export function setMailTransport(transport: MailTransport | null): void {
	transportImpl = transport ?? nodemailerTransport;
}

/** A failure the retry policy can read: transient errors are tried again, the rest are final. */
export class MailError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
		this.name = "MailError";
	}
}

const TRANSIENT_CODES: Record<string, true> = {
	ECONNECTION: true,
	ETIMEDOUT: true,
	ESOCKET: true,
	ECONNREFUSED: true,
	ECONNRESET: true,
};

function toMailError(e: unknown): MailError {
	if (e instanceof MailError) return e;
	const err = e as { code?: unknown; responseCode?: unknown; message?: unknown };
	const code = typeof err.code === "string" ? err.code : "";
	const response = typeof err.responseCode === "number" ? err.responseCode : 0;
	const retryable = Object.hasOwn(TRANSIENT_CODES, code) || (response >= 400 && response < 500);
	const message =
		typeof err.message === "string" ? err.message : "The mail server refused the message.";
	return new MailError(message, retryable);
}

export type MailSettings = {
	host: string;
	port: number;
	encryption: "starttls" | "tls" | "none";
	username?: string | undefined;
	password?: string | undefined;
	from: string;
	to: string[];
};

/**
 * Send one message. The host is resolved and checked here (private ranges need the organization opt-in) and
 * the connection goes to the validated address, with the real name used for certificate verification.
 */
export async function sendMail(
	settings: MailSettings,
	subject: string,
	text: string,
	allowPrivate: boolean,
): Promise<void> {
	const addresses = await resolveAllowed(settings.host, { allowPrivate });
	let last: MailError | null = null;
	for (const address of addresses.slice(0, 3)) {
		try {
			await transportImpl({
				address,
				port: settings.port,
				secure: settings.encryption === "tls",
				requireTLS: settings.encryption === "starttls",
				ignoreTLS: settings.encryption === "none",
				servername: isIP(settings.host) === 0 ? settings.host : undefined,
				auth:
					settings.username && settings.password
						? { user: settings.username, pass: settings.password }
						: undefined,
				from: settings.from,
				to: settings.to,
				subject: subject.replace(/\s+/g, " ").slice(0, 200),
				text,
			});
			return;
		} catch (e) {
			last = toMailError(e);
			if (!last.retryable) throw last;
		}
	}
	throw last ?? new MailError("The mail server could not be reached.", true);
}
