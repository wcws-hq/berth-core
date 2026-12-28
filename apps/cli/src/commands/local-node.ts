import { appendAudit, type DbHandle, node, organization, service } from "@wcws/db";
import { and, count, eq, isNull } from "drizzle-orm";
import { CliError, type CliSettings, withDb } from "../context";
import type { Io } from "../io";
import { issueJoinToken, pickOrganization } from "./enroll-token";

/** Exit code of `enroll-local` when the node is already enrolled: nothing is printed and nothing was created. */
const ENROLLED_ALREADY = 10;
/** Exit code of `enroll-local` before first-run setup: there is no organization yet. The installer waits and asks again. */
const SETUP_PENDING = 11;

export type LocalNodeArgs = { name?: string; org?: string; yes?: boolean };

function nameOf(args: LocalNodeArgs): string {
	const name = args.name?.trim();
	if (!name || name.length > 64) {
		throw new CliError(
			"--name <node name> is required (1 to 64 characters), e.g. --name $(hostname)",
		);
	}
	return name;
}

async function findNode(h: DbHandle, orgId: string, name: string) {
	return (
		await h.db
			.select()
			.from(node)
			.where(and(eq(node.organizationId, orgId), eq(node.name, name)))
			.limit(1)
	)[0];
}

async function organizationCount(h: DbHandle): Promise<number> {
	return (await h.db.select({ n: count() }).from(organization))[0]?.n ?? 0;
}

/**
 * Single-server installs: issue the join token for the Docker node on the machine the control plane runs on. It works
 * without a web session and the token is an ordinary single-use token: the agent enrolls with it over the gateway like
 * any other, mutual TLS included. The token is printed on stdout only, for the installer to capture; it is never
 * printed to a terminal. When a node of that name is already enrolled nothing is created and nothing is printed, so
 * running the installer again never enrolls twice.
 */
export async function enrollLocalCommand(
	s: CliSettings,
	io: Io,
	args: LocalNodeArgs,
	stdoutIsTty: boolean,
): Promise<number> {
	const name = nameOf(args);
	if (stdoutIsTty) {
		throw new CliError(
			"Refusing to print a join token to a terminal. Capture it instead, for example: token=$(wcws enroll-local --name <node name>)",
		);
	}
	const issued = await withDb(s, async (h) => {
		if ((await organizationCount(h)) === 0) return "setup" as const;
		const org = await pickOrganization(h, args.org, true);
		const existing = await findNode(h, org.id, name);
		if (existing && existing.revokedAt === null) return "enrolled" as const;
		return issueJoinToken(h, s, { name, runtime: "docker", org: org.slug, local: true });
	});
	if (issued === "setup") {
		io.err(
			"First-run setup is not finished, so there is no organization to enroll the node into. Create the owner account first (wcws setup-token prints the link).",
		);
		return SETUP_PENDING;
	}
	if (issued === "enrolled") {
		io.err(`A node named "${name}" is already enrolled; no token was created.`);
		return ENROLLED_ALREADY;
	}
	io.err(
		`Join token for "${name}" (docker, organization ${issued.org}). Valid for 15 minutes, single use.`,
	);
	io.out(issued.token);
	return 0;
}

/**
 * `<state> <services>` on one line. State is setup (first-run setup is not finished), missing, pending (enrolled, never
 * connected), offline, online (connected, edge not prepared yet), ready (connected and prepared) or revoked. The installer
 * waits for ready, and `berth apps disable` refuses while services run on the node.
 */
export async function localNodeStatusCommand(
	s: CliSettings,
	io: Io,
	args: LocalNodeArgs,
): Promise<number> {
	const name = nameOf(args);
	const line = await withDb(s, async (h) => {
		if ((await organizationCount(h)) === 0) return "setup 0";
		const org = await pickOrganization(h, args.org, true);
		const row = await findNode(h, org.id, name);
		if (!row) return "missing 0";
		const services =
			(
				await h.db
					.select({ n: count() })
					.from(service)
					.where(and(eq(service.organizationId, org.id), eq(service.nodeId, row.id)))
			)[0]?.n ?? 0;
		if (row.revokedAt !== null) return `revoked ${services}`;
		if (row.status !== "online")
			return `${row.status === "pending" ? "pending" : "offline"} ${services}`;
		const prepare = row.info.prepare as { ok?: unknown } | undefined;
		return `${prepare?.ok === true ? "ready" : "online"} ${services}`;
	});
	io.out(line);
	return 0;
}

/**
 * Takes the node of this server out of the control plane when single-server mode is switched off. A node with services
 * is revoked instead of deleted (its services still point at it) and only with --yes; an empty one is deleted.
 */
export async function removeLocalNodeCommand(
	s: CliSettings,
	io: Io,
	args: LocalNodeArgs,
): Promise<number> {
	const name = nameOf(args);
	const outcome = await withDb(s, async (h) => {
		const org = await pickOrganization(h, args.org, true);
		const row = await findNode(h, org.id, name);
		if (!row) return "missing";
		const services =
			(
				await h.db
					.select({ n: count() })
					.from(service)
					.where(and(eq(service.organizationId, org.id), eq(service.nodeId, row.id)))
			)[0]?.n ?? 0;
		if (services > 0 && !args.yes) {
			throw new CliError(
				`${services} service(s) still run on "${name}". Move or delete them first, or add --yes to revoke the node and leave them without a server.`,
			);
		}
		await h.db.transaction(async (tx) => {
			const audit = {
				organizationId: org.id,
				actorType: "system" as const,
				actorLabel: "wcws cli",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
			};
			if (services > 0) {
				if (row.revokedAt === null) {
					await tx
						.update(node)
						.set({ revokedAt: new Date(), status: "revoked", updatedAt: new Date() })
						.where(and(eq(node.id, row.id), isNull(node.revokedAt)));
					await appendAudit(tx, {
						...audit,
						action: "node.revoke",
						metadata: { via: "cli", local: true },
					});
				}
			} else {
				await tx.delete(node).where(eq(node.id, row.id));
				await appendAudit(tx, {
					...audit,
					action: "node.delete",
					metadata: { via: "cli", local: true },
				});
			}
		});
		return services > 0 ? "revoked" : "deleted";
	});
	io.out(outcome);
	return 0;
}
