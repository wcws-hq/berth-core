import type { Keyring } from "@wcws/crypto";
import { type DbOrTx, githubApp, gitProvider, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { assertSafeUrlSyntax } from "../../safe-fetch";
import { iso } from "../../util";
import { getInstallationToken, privateKeyAad } from "../githubApp/token";
import { type GitKind, NEEDS_BASE_URL, type ProviderCreds, SELF_HOSTABLE } from "./providers";

const log = getLogger("gitProvider");

export const tokenAad = (id: string): string => `git_provider.token:${id}`;
export const webhookSecretAad = (id: string): string => `git_provider.webhook_secret:${id}`;

/** Server root of a self-hosted provider: https, no credentials, no private literal addresses. */
export const BaseUrl = z
	.string()
	.trim()
	.max(512)
	.transform((value, ctx) => {
		try {
			const url = new URL(value);
			assertSafeUrlSyntax(url);
			url.hash = "";
			url.search = "";
			return url.toString().replace(/\/+$/, "");
		} catch (e) {
			ctx.addIssue({
				code: "custom",
				message: e instanceof AppError ? e.message : "must be a valid https URL",
			});
			return z.NEVER;
		}
	});

/** Cross-field rules for the create input; shared with tests through the router. */
export function checkKindFields(input: {
	kind: GitKind;
	baseUrl?: string | undefined;
	username?: string | undefined;
}): void {
	if (input.baseUrl && !SELF_HOSTABLE.includes(input.kind)) {
		throw new AppError("BAD_REQUEST", `${input.kind} does not support a custom server URL.`);
	}
	if (!input.baseUrl && NEEDS_BASE_URL.includes(input.kind)) {
		throw new AppError("BAD_REQUEST", `${input.kind} providers need a server URL.`);
	}
	if (input.kind === "bitbucket" && !input.username) {
		throw new AppError(
			"BAD_REQUEST",
			"Bitbucket needs the account username that owns the app password.",
		);
	}
}

/** Metadata only: neither the token nor the webhook secret is ever selected into a response. */
export const toDto = (
	r: Omit<typeof gitProvider.$inferSelect, "token" | "webhookSecret">,
	appName: string | null = null,
) => ({
	id: r.id,
	name: r.name,
	kind: r.kind as GitKind,
	baseUrl: r.baseUrl,
	username: r.username,
	authMode: (r.githubAppId ? "app" : "token") as "app" | "token",
	appName,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

const CLOUD_GIT_HOSTS: Partial<Record<GitKind, string>> = {
	github: "github.com",
	gitlab: "gitlab.com",
	bitbucket: "bitbucket.org",
};

/** The one host a provider's token may be sent to; null when the provider has no usable host. */
export function gitProviderHost(p: { kind: string; baseUrl: string | null }): string | null {
	if (p.baseUrl) {
		try {
			return new URL(p.baseUrl).host.toLowerCase();
		} catch {
			return null;
		}
	}
	return CLOUD_GIT_HOSTS[p.kind as GitKind] ?? null;
}

/** A repository URL may only be paired with a provider whose host it is. */
export function repoUrlMatchesProvider(
	repoUrl: string,
	p: { kind: string; baseUrl: string | null },
): boolean {
	const expected = gitProviderHost(p);
	if (!expected) return false;
	try {
		return new URL(repoUrl).host.toLowerCase() === expected;
	} catch {
		return false;
	}
}

/**
 * Credentials for the deploy engine / builder to clone private repositories. Scoped by organization
 * so a service can never borrow another tenant's token. With `repoUrl`, the token is only released when
 * the repository is on the provider's own host.
 */
export async function resolveGitToken(
	db: DbOrTx,
	keyring: Keyring,
	providerId: string,
	organizationId: string,
	repoUrl?: string,
): Promise<ProviderCreds> {
	const row = (
		await db
			.select()
			.from(gitProvider)
			.where(and(eq(gitProvider.id, providerId), eq(gitProvider.organizationId, organizationId)))
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "Git provider not found");
	if (repoUrl !== undefined && !repoUrlMatchesProvider(repoUrl, row)) {
		throw new AppError(
			"POLICY_VIOLATION",
			"The repository URL is not on the git provider's host, so its token is not sent.",
		);
	}
	try {
		if (row.githubAppId && row.installationId) {
			const app = (
				await db
					.select()
					.from(githubApp)
					.where(
						and(eq(githubApp.id, row.githubAppId), eq(githubApp.organizationId, organizationId)),
					)
					.limit(1)
			)[0];
			if (!app) throw new AppError("NOT_FOUND", "The GitHub App of this provider no longer exists");
			const token = await getInstallationToken({
				providerId: row.id,
				appId: app.appId,
				installationId: row.installationId,
				privateKeyPem: keyring.decrypt(app.privateKey, privateKeyAad(app.id)),
			});
			// GitHub expects this fixed username when an installation token is used to clone over https.
			return { kind: "github", baseUrl: null, username: "x-access-token", token, authMode: "app" };
		}
		if (!row.token) throw new AppError("INTERNAL", "The git provider has no token");
		return {
			kind: row.kind as GitKind,
			baseUrl: row.baseUrl,
			username: row.username,
			token: keyring.decrypt(row.token, tokenAad(row.id)),
		};
	} catch (e) {
		if (e instanceof AppError) throw e;
		log.error({ err: e, gitProviderId: row.id }, "git token decryption failed");
		throw new AppError("INTERNAL", "The git provider token could not be decrypted");
	}
}

/** Names of services in the organization that clone through this provider. */
export async function servicesUsingProvider(
	db: DbOrTx,
	organizationId: string,
	providerId: string,
	limit = 5,
): Promise<string[]> {
	const rows = await db
		.select({ name: service.name })
		.from(service)
		.where(
			and(
				eq(service.organizationId, organizationId),
				sql`${service.spec} -> 'source' ->> 'gitProviderId' = ${providerId}`,
			),
		)
		.limit(limit);
	return rows.map((r) => r.name);
}

/** Page number carried in an opaque cursor. */
export function decodePage(cursor: string | undefined): number {
	if (!cursor) return 1;
	const n = Number(Buffer.from(cursor, "base64url").toString("utf8"));
	if (!Number.isInteger(n) || n < 1 || n > 10_000) {
		throw new AppError("BAD_REQUEST", "Invalid pagination cursor");
	}
	return n;
}

export const encodePage = (page: number): string => Buffer.from(String(page)).toString("base64url");
