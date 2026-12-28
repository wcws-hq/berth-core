import { certSha256Fingerprint, randomToken, sha256Hex } from "@wcws/crypto";
import { appendAudit, type DbHandle, enrollToken, instanceSetting, organization } from "@wcws/db";
import {
	AGENT_ROUTES,
	JOIN_TOKEN_PREFIX,
	LOCAL_NODE_SETTING_KEY,
	newId,
	type RuntimeKind,
	RuntimeKindSchema,
} from "@wcws/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { CliError, type CliSettings, withDb } from "../context";
import type { Io } from "../io";

const TTL_MS = 15 * 60_000;
/** Public CA certificate written by the API on first boot (same key as the gateway module). */
const CA_CERT_KEY = "pki.ca_cert";

export type EnrollTokenArgs = { name?: string; runtime?: string; org?: string };

function parseArgs(args: EnrollTokenArgs): { name: string; runtime: RuntimeKind } {
	const name = args.name?.trim();
	if (!name || name.length > 64) {
		throw new CliError(
			"--name <label> is required (1 to 64 characters), e.g. --name build-server-1",
		);
	}
	const runtime = RuntimeKindSchema.safeParse(args.runtime);
	if (!runtime.success) throw new CliError("--runtime docker|kubernetes is required");
	return { name, runtime: runtime.data };
}

/**
 * The organization a command acts on: the one named with --org, else the only one. With `preferOperator` (the commands of
 * single-server mode) an install with several organizations means the operator organization, the one first-run setup made.
 */
export async function pickOrganization(
	h: DbHandle,
	slug: string | undefined,
	preferOperator = false,
): Promise<{ id: string; slug: string }> {
	const orgs = await h.db
		.select({ id: organization.id, slug: organization.slug, isOperator: organization.isOperator })
		.from(organization)
		.orderBy(asc(organization.createdAt));
	if (orgs.length === 0) {
		throw new CliError(
			"No organization exists yet. Complete first-run setup (wcws setup-token prints the URL), then retry.",
		);
	}
	const fallback = preferOperator ? (orgs.find((o) => o.isOperator) ?? undefined) : undefined;
	const org = slug
		? orgs.find((o) => o.slug === slug)
		: (fallback ?? (orgs.length === 1 ? orgs[0] : undefined));
	if (!org) {
		throw new CliError(
			slug
				? `No organization with slug "${slug}". Existing: ${orgs.map((o) => o.slug).join(", ")}`
				: `Several organizations exist; pick one with --org <slug>: ${orgs.map((o) => o.slug).join(", ")}`,
		);
	}
	return org;
}

/**
 * Stores a new single-use join token (its hash only) with an audit entry and returns the token string, the only place
 * the secret ever exists. `local` marks the token as the one for the server the control plane runs on: the node it
 * enrolls is then shown as "This server".
 */
export async function issueJoinToken(
	h: DbHandle,
	s: CliSettings,
	args: { name: string; runtime: RuntimeKind; org?: string; local?: boolean },
): Promise<{ org: string; token: string }> {
	const org = await pickOrganization(h, args.org);
	const ca = (
		await h.db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(and(isNull(instanceSetting.organizationId), eq(instanceSetting.key, CA_CERT_KEY)))
			.limit(1)
	)[0]?.value;
	if (typeof ca !== "string") {
		throw new CliError(
			"The control plane has not created its certificate authority yet. Start the API once (it does this on first boot), then retry.",
		);
	}
	const secret = randomToken(32);
	const id = newId("enr");
	await h.db.transaction(async (tx) => {
		await tx.insert(enrollToken).values({
			id,
			organizationId: org.id,
			name: args.name,
			tokenHash: sha256Hex(secret),
			runtime: args.runtime,
			expiresAt: new Date(Date.now() + TTL_MS),
		});
		if (args.local) {
			await tx
				.insert(instanceSetting)
				.values({
					organizationId: org.id,
					key: LOCAL_NODE_SETTING_KEY,
					value: { tokenId: id },
				})
				.onConflictDoUpdate({
					target: [instanceSetting.organizationId, instanceSetting.key],
					targetWhere: sql`organization_id is not null`,
					set: { value: { tokenId: id }, updatedAt: new Date() },
				});
		}
		await appendAudit(tx, {
			organizationId: org.id,
			actorType: "system",
			actorLabel: "wcws cli",
			action: "node.enroll_token",
			resourceType: "enroll_token",
			resourceId: id,
			resourceName: args.name,
			metadata: { runtime: args.runtime, via: "cli", ...(args.local ? { local: true } : {}) },
		});
	});
	const enrollUrl = new URL(s.gatewayUrl);
	enrollUrl.pathname = `${enrollUrl.pathname.replace(/\/+$/, "")}${AGENT_ROUTES.enroll}`;
	const payload = {
		gateway: s.gatewayUrl,
		enrollUrl: enrollUrl.toString(),
		caSha256: certSha256Fingerprint(ca),
		secret,
	};
	return {
		org: org.slug,
		token: `${JOIN_TOKEN_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`,
	};
}

/** Create a single-use join token straight in the database (for bootstrapping before anyone can sign in). */
export async function enrollTokenCommand(
	s: CliSettings,
	io: Io,
	args: EnrollTokenArgs,
): Promise<number> {
	const { name, runtime } = parseArgs(args);
	const issued = await withDb(s, (h) => issueJoinToken(h, s, { name, runtime, org: args.org }));
	io.err(
		`Join token for "${name}" (${runtime}, organization ${issued.org}). Valid for 15 minutes, single use.`,
	);
	io.out(issued.token);
	return 0;
}
