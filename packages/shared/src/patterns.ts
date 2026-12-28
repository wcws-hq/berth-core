import { z } from "zod";

export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/;
export const HOSTNAME_RE =
	/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
/**
 * A leading `*.` plus a hostname with at least two labels (`*.apps.example.com`, never `*.com`). Only a domain that
 * the spec marks `wildcard` may use it, and only together with a DNS provider or a certificate.
 */
export const WILDCARD_HOSTNAME_RE =
	/^\*\.(?=.{1,251}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/**
 * Characters allowed in a route path. Nothing that could close a backtick-quoted Traefik rule argument:
 * no backtick, quote, parenthesis, whitespace, `|`, `&` or `\`.
 */
export const SAFE_ROUTE_PATH_RE = /^\/[A-Za-z0-9._~!$*+,;=:@%/-]*$/;
/** Name of a secret in an environment (also the key of `secretEnv` references). */
export const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export const slug = z
	.string()
	.regex(SLUG_RE, "lowercase letters, digits and dashes, 1 to 48 chars");
export const hostname = z.string().toLowerCase().regex(HOSTNAME_RE, "must be a valid hostname");
export const routePath = z
	.string()
	.max(255)
	.regex(
		SAFE_ROUTE_PATH_RE,
		"must start with / and contain only letters, digits and . _ ~ ! $ * + , ; = : @ % / -",
	);
export const port = z.number().int().min(1).max(65535);
export const absPath = z
	.string()
	.min(1)
	.max(512)
	.regex(/^\/[^\0]*$/, "must be an absolute path")
	.refine((p) => !p.split("/").includes(".."), "must not contain '..'");
