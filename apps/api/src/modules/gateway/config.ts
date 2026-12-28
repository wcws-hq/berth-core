import { join } from "node:path";
import { readDotEnv } from "@wcws/db";
import { z } from "zod";
import type { Config } from "../../config";

const EnvSchema = z.object({
	WCWS_GATEWAY_BIND: z.string().min(1).default("127.0.0.1"),
	/** Listening port; defaults to the port of WCWS_GATEWAY_URL (4443 when the URL has none). 0 picks a free port. */
	WCWS_GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).optional(),
	WCWS_EDGE_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8088),
	WCWS_EDGE_HTTPS_PORT: z.coerce.number().int().min(1).max(65535).default(8443),
	WCWS_METRICS_RETENTION_HOURS: z.coerce
		.number()
		.int()
		.min(1)
		.max(24 * 90)
		.default(24),
});

export type GatewayConfig = {
	/** URL agents are told to connect to (from WCWS_GATEWAY_URL). */
	url: string;
	bind: string;
	port: number;
	/** Names and addresses the gateway certificate must cover. */
	hosts: string[];
	edge: { httpPort: number; httpsPort: number };
	metricsRetentionHours: number;
};

class GatewayConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GatewayConfigError";
	}
}

/** Gateway settings from the environment, with `data/.env` filling in what is not set. */
export function loadGatewayConfig(
	config: Pick<Config, "gatewayUrl" | "dataDir">,
	env: Record<string, string | undefined> = process.env,
): GatewayConfig {
	const merged = { ...readDotEnv(join(config.dataDir, ".env")), ...env };
	const parsed = EnvSchema.safeParse(merged);
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
		throw new GatewayConfigError(`invalid gateway configuration: ${issues}`);
	}
	const e = parsed.data;
	const url = new URL(config.gatewayUrl);
	if (url.protocol !== "https:") {
		throw new GatewayConfigError("WCWS_GATEWAY_URL must be an https:// URL");
	}
	const host = url.hostname.replace(/^\[|\]$/g, "");
	return {
		url: config.gatewayUrl,
		bind: e.WCWS_GATEWAY_BIND,
		port: e.WCWS_GATEWAY_PORT ?? (url.port ? Number(url.port) : 4443),
		hosts: [...new Set([host, "localhost", "127.0.0.1"])],
		edge: { httpPort: e.WCWS_EDGE_HTTP_PORT, httpsPort: e.WCWS_EDGE_HTTPS_PORT },
		metricsRetentionHours: e.WCWS_METRICS_RETENTION_HOURS,
	};
}
