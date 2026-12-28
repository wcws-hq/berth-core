import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import {
	backupTarget,
	certificate,
	composeStack,
	dnsProvider,
	githubApp,
	gitProvider,
	instanceSecret,
	notificationChannel,
	registry,
	secret,
	ssoLogin,
	ssoProvider,
} from "./schema";

/**
 * Every column holding a `wenv1.*` envelope, with the row key and AAD context used to encrypt it.
 * Key rotation walks this list; a test asserts it covers every `envelope()` column in the schema,
 * so a new secret column cannot be forgotten.
 */
export type EnvelopeColumn = {
	table: PgTable;
	tableName: string;
	columnName: string;
	/** Property name on the drizzle table object (what `.set()` expects). */
	property: string;
	/** Column holding the row key that goes into the AAD. */
	keyColumn: AnyPgColumn;
	valueColumn: AnyPgColumn;
	aad(rowKey: string): string;
};

export const ENVELOPE_COLUMNS: readonly EnvelopeColumn[] = [
	{
		table: secret,
		tableName: "secret",
		columnName: "value",
		property: "value",
		keyColumn: secret.id,
		valueColumn: secret.value,
		aad: (id) => `secret.value:${id}`,
	},
	{
		table: registry,
		tableName: "registry",
		columnName: "password",
		property: "password",
		keyColumn: registry.id,
		valueColumn: registry.password,
		aad: (id) => `registry.password:${id}`,
	},
	{
		table: githubApp,
		tableName: "github_app",
		columnName: "private_key",
		property: "privateKey",
		keyColumn: githubApp.id,
		valueColumn: githubApp.privateKey,
		aad: (id) => `github_app.private_key:${id}`,
	},
	{
		table: githubApp,
		tableName: "github_app",
		columnName: "client_secret",
		property: "clientSecret",
		keyColumn: githubApp.id,
		valueColumn: githubApp.clientSecret,
		aad: (id) => `github_app.client_secret:${id}`,
	},
	{
		table: githubApp,
		tableName: "github_app",
		columnName: "webhook_secret",
		property: "webhookSecret",
		keyColumn: githubApp.id,
		valueColumn: githubApp.webhookSecret,
		aad: (id) => `github_app.webhook_secret:${id}`,
	},
	{
		table: gitProvider,
		tableName: "git_provider",
		columnName: "token",
		property: "token",
		keyColumn: gitProvider.id,
		valueColumn: gitProvider.token,
		aad: (id) => `git_provider.token:${id}`,
	},
	{
		table: gitProvider,
		tableName: "git_provider",
		columnName: "webhook_secret",
		property: "webhookSecret",
		keyColumn: gitProvider.id,
		valueColumn: gitProvider.webhookSecret,
		aad: (id) => `git_provider.webhook_secret:${id}`,
	},
	{
		table: backupTarget,
		tableName: "backup_target",
		columnName: "access_key",
		property: "accessKey",
		keyColumn: backupTarget.id,
		valueColumn: backupTarget.accessKey,
		aad: (id) => `backup_target.access_key:${id}`,
	},
	{
		table: backupTarget,
		tableName: "backup_target",
		columnName: "secret_key",
		property: "secretKey",
		keyColumn: backupTarget.id,
		valueColumn: backupTarget.secretKey,
		aad: (id) => `backup_target.secret_key:${id}`,
	},
	{
		table: notificationChannel,
		tableName: "notification_channel",
		columnName: "secret",
		property: "secret",
		keyColumn: notificationChannel.id,
		valueColumn: notificationChannel.secret,
		aad: (id) => `notification_channel.secret:${id}`,
	},
	{
		table: certificate,
		tableName: "certificate",
		columnName: "chain",
		property: "chain",
		keyColumn: certificate.id,
		valueColumn: certificate.chain,
		aad: (id) => `certificate.chain:${id}`,
	},
	{
		table: certificate,
		tableName: "certificate",
		columnName: "private_key",
		property: "privateKey",
		keyColumn: certificate.id,
		valueColumn: certificate.privateKey,
		aad: (id) => `certificate.private_key:${id}`,
	},
	{
		table: instanceSecret,
		tableName: "instance_secret",
		columnName: "value",
		property: "value",
		keyColumn: instanceSecret.name,
		valueColumn: instanceSecret.value,
		aad: (name) => `instance_secret.value:${name}`,
	},
	{
		table: composeStack,
		tableName: "compose_stack",
		columnName: "env_text",
		property: "envText",
		keyColumn: composeStack.id,
		valueColumn: composeStack.envText,
		aad: (id) => `compose_stack.env_text:${id}`,
	},
	{
		table: dnsProvider,
		tableName: "dns_provider",
		columnName: "credentials",
		property: "credentials",
		keyColumn: dnsProvider.id,
		valueColumn: dnsProvider.credentials,
		aad: (id) => `dns_provider.credentials:${id}`,
	},
	{
		table: ssoProvider,
		tableName: "sso_provider",
		columnName: "client_secret",
		property: "clientSecret",
		keyColumn: ssoProvider.id,
		valueColumn: ssoProvider.clientSecret,
		aad: (id) => `sso_provider.client_secret:${id}`,
	},
	{
		table: ssoLogin,
		tableName: "sso_login",
		columnName: "code_verifier",
		property: "codeVerifier",
		keyColumn: ssoLogin.id,
		valueColumn: ssoLogin.codeVerifier,
		aad: (id) => `sso_login.code_verifier:${id}`,
	},
];
