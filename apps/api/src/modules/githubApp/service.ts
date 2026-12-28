import type { Keyring } from "@wcws/crypto";
import { type DbOrTx, githubApp, gitProvider, toEnvelope } from "@wcws/db";
import { AppError, newId } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { audit } from "../../audit";
import type { Context } from "../../context";
import { iso } from "../../util";
import { webhookSecretAad } from "../gitProvider/service";
import type { ConvertedApp, InstallationInfo } from "./client";
import { appWebhookSecretAad, clientSecretAad, privateKeyAad } from "./token";

type AppRow = typeof githubApp.$inferSelect;

const GITHUB_URL = "https://github.com";

/** Metadata only: the private key, client secret and webhook secret never leave the server. */
export const toAppDto = (r: Omit<AppRow, "privateKey" | "clientSecret" | "webhookSecret">) => ({
	id: r.id,
	appId: r.appId,
	slug: r.slug,
	name: r.name,
	htmlUrl: r.htmlUrl,
	createdAt: iso(r.createdAt),
});

/** Where the person goes to install the app on an account of their choosing. */
export const installPageUrl = (slug: string, state: string): string =>
	`${GITHUB_URL}/apps/${slug}/installations/new?state=${encodeURIComponent(state)}`;

/** The form target for the manifest flow: the account, or an organization when a login is given. */
export const manifestPostUrl = (organizationLogin: string | undefined): string =>
	organizationLogin
		? `${GITHUB_URL}/organizations/${organizationLogin}/settings/apps/new`
		: `${GITHUB_URL}/settings/apps/new`;

/** The GitHub App definition posted to GitHub. `appRowId` is reserved now because it is part of the webhook address. */
export function buildManifest(baseUrl: string, appRowId: string): Record<string, unknown> {
	const host = new URL(baseUrl).hostname;
	return {
		// GitHub allows 34 characters; the person can rename it on the GitHub page.
		name: `Berth ${host}`.slice(0, 34),
		url: baseUrl,
		hook_attributes: { url: `${baseUrl}/hooks/github-app/${appRowId}`, active: true },
		redirect_url: `${baseUrl}/api/github-app/callback`,
		setup_url: `${baseUrl}/api/github-app/installed`,
		setup_on_update: true,
		public: false,
		default_permissions: { contents: "read", metadata: "read", pull_requests: "read" },
		default_events: ["push", "pull_request"],
	};
}

type AuditCtx = Pick<
	Context,
	"deps" | "requestId" | "ip" | "userAgent" | "user" | "org" | "apiKeyId"
>;

/** Store the app GitHub just created, with every secret sealed under this row's id. */
export async function saveApp(
	ctx: AuditCtx,
	rowId: string,
	organizationId: string,
	converted: ConvertedApp,
): Promise<AppRow> {
	const { keyring } = ctx.deps;
	return ctx.deps.db.transaction(async (tx) => {
		const [row] = await tx
			.insert(githubApp)
			.values({
				id: rowId,
				organizationId,
				appId: String(converted.id),
				slug: converted.slug,
				name: converted.name,
				clientId: converted.client_id,
				htmlUrl: converted.html_url,
				privateKey: toEnvelope(keyring.encrypt(converted.pem, privateKeyAad(rowId))),
				clientSecret: toEnvelope(keyring.encrypt(converted.client_secret, clientSecretAad(rowId))),
				webhookSecret: toEnvelope(
					keyring.encrypt(converted.webhook_secret, appWebhookSecretAad(rowId)),
				),
				createdBy: ctx.user?.id ?? null,
			})
			.returning();
		if (!row) throw new AppError("INTERNAL", "The GitHub App could not be stored");
		await audit.record(
			ctx,
			{
				action: "githubApp.create",
				resourceType: "githubApp",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { appId: row.appId, slug: row.slug },
			},
			tx,
		);
		return row;
	});
}

export async function loadApp(
	db: DbOrTx,
	id: string,
	organizationId: string,
): Promise<AppRow | undefined> {
	return (
		await db
			.select()
			.from(githubApp)
			.where(and(eq(githubApp.id, id), eq(githubApp.organizationId, organizationId)))
			.limit(1)
	)[0];
}

export function appPrivateKey(keyring: Keyring, app: Pick<AppRow, "id" | "privateKey">): string {
	return keyring.decrypt(app.privateKey, privateKeyAad(app.id));
}

/** A provider name that is free in the organization: the account login, then a suffixed variant. */
async function freeProviderName(
	db: DbOrTx,
	organizationId: string,
	login: string,
): Promise<string> {
	const base = login.slice(0, 48);
	for (let i = 0; i < 50; i++) {
		const name = i === 0 ? base : `${base} (app ${i + 1})`;
		const taken = await db
			.select({ id: gitProvider.id })
			.from(gitProvider)
			.where(and(eq(gitProvider.organizationId, organizationId), eq(gitProvider.name, name)))
			.limit(1);
		if (taken.length === 0) return name;
	}
	throw new AppError("CONFLICT", "Too many providers share this account name.");
}

/**
 * The provider row for one installation of an app. Returns the existing row when this installation is already
 * known (installing again or changing the selected repositories), so no duplicate is ever created.
 */
export async function ensureInstallationProvider(
	ctx: AuditCtx,
	app: AppRow,
	installation: InstallationInfo,
): Promise<{ id: string; name: string; created: boolean }> {
	const installationId = String(installation.id);
	const { keyring } = ctx.deps;
	return ctx.deps.db.transaction(async (tx) => {
		const existing = (
			await tx
				.select({ id: gitProvider.id, name: gitProvider.name })
				.from(gitProvider)
				.where(
					and(eq(gitProvider.githubAppId, app.id), eq(gitProvider.installationId, installationId)),
				)
				.limit(1)
		)[0];
		if (existing) return { ...existing, created: false };

		const id = newId("gpr");
		const login = installation.account?.login ?? app.slug;
		const name = await freeProviderName(tx, app.organizationId, login);
		const appSecret = keyring.decrypt(app.webhookSecret, appWebhookSecretAad(app.id));
		await tx.insert(gitProvider).values({
			id,
			organizationId: app.organizationId,
			name,
			kind: "github",
			token: null,
			// A copy of the app's secret under this row's own AAD, so the existing delivery checks need no change.
			webhookSecret: toEnvelope(keyring.encrypt(appSecret, webhookSecretAad(id))),
			githubAppId: app.id,
			installationId,
			createdBy: ctx.user?.id ?? null,
		});
		await audit.record(
			ctx,
			{
				action: "githubApp.install",
				resourceType: "gitProvider",
				resourceId: id,
				resourceName: name,
				metadata: {
					githubAppId: app.id,
					installationId,
					account: login,
					accountType: installation.account?.type ?? null,
				},
			},
			tx,
		);
		return { id, name, created: true };
	});
}
