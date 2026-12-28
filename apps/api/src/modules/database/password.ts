import { deployment, type Envelope, secret, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, type DatabaseEngine, ExecResultSchema } from "@wcws/shared";
import { and, eq, inArray } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { found } from "../../util";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { PENDING_OR_RUNNING } from "../deploy/state";
import { getAgentHub } from "../gateway/hub";
import { getDeployEngine } from "../template/engine-port";
import { secretValueAad } from "../template/provision";
import {
	NEW_PASSWORD_ENV,
	NEW_ROOT_PASSWORD_ENV,
	needsRedeployAfterPasswordChange,
	OLD_PASSWORD_ENV,
	OLD_ROOT_PASSWORD_ENV,
	passwordChangeCommand,
} from "./engine-commands";
import { redactValues } from "./redact";
import {
	describeDatabase,
	generatePassword,
	loadDatabase,
	passwordSecretNames,
	readSecretValue,
} from "./service";

const log = getLogger("database.password");

/** The change inside the database is quick; anything longer means it is stuck. */
const CHANGE_TIMEOUT_SEC = 60;
const STORE_ATTEMPTS = 3;
const STORE_RETRY_MS = 150;
const TAIL_SHOWN_CHARS = 400;

export type PasswordRotation = {
	engine: string;
	/** Names of the secrets that now hold new values. Never the values. */
	secretNames: string[];
	/**
	 * Engines that keep the password in the container's environment (the engine shell, health check or start command)
	 * need a redeploy so that environment matches the new value.
	 */
	redeploy:
		| { state: "not_needed" }
		| { state: "queued"; deploymentId: string }
		| { state: "failed"; error: string };
};

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/**
 * Generates a new password and puts it in effect inside the running database first, then in the secret store.
 * The order is the point: if the database refuses, the stored secret is untouched and still matches the database;
 * the new envelopes are built before the database is touched, so the only thing left to fail afterwards is the
 * write, which is retried. A database that changed while the store did not is reported loudly, without any value.
 */
export async function rotatePassword(ctx: OrgContext, id: string): Promise<PasswordRotation> {
	if (!ctx.perms.has("service:update")) {
		throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
	const row = await loadDatabase(ctx, id);
	const db = describeDatabase(row);
	const nodeId = row.nodeId ?? row.spec.nodeId;
	const hub = getAgentHub();

	if (row.desiredState === "stopped") {
		throw new AppError(
			"CONFLICT",
			"The database is stopped. Start it before you change its password.",
		);
	}
	const [busy] = await ctx.deps.db
		.select({ id: deployment.id })
		.from(deployment)
		.where(
			and(eq(deployment.serviceId, row.id), inArray(deployment.status, [...PENDING_OR_RUNNING])),
		)
		.limit(1);
	if (busy) {
		throw new AppError(
			"CONFLICT",
			"A deployment is in progress. Wait for it to finish before you change the password.",
		);
	}
	if (!hub.isOnline(nodeId)) {
		throw new AppError("CONFLICT", "The server that runs this database is offline.");
	}

	const names = passwordSecretNames(row);
	const read = (name: string) =>
		readSecretValue(ctx.deps.db, ctx.deps.keyring, ctx.org.orgId, row.environmentId, name);
	const oldPassword = await read(names.password);
	const oldRoot = names.root ? await read(names.root) : null;
	const newPassword = generatePassword();
	const newRoot = names.root ? generatePassword() : null;

	// Envelopes first: nothing that can fail for a reason of ours is left for after the database changed.
	const targets = [
		{ name: names.password, value: newPassword },
		...(names.root && newRoot ? [{ name: names.root, value: newRoot }] : []),
	];
	const rows = await ctx.repo.query(secret, {
		where: [
			eq(secret.environmentId, row.environmentId),
			inArray(
				secret.name,
				targets.map((t) => t.name),
			),
		],
	});
	const envelopes = targets.map((t) => {
		const stored = found(
			rows.find((r) => r.name === t.name),
			"Secret",
		);
		return {
			id: stored.id,
			name: t.name,
			value: toEnvelope(ctx.deps.keyring.encrypt(t.value, secretValueAad(stored.id))),
		};
	});

	const everySecret = [
		oldPassword,
		newPassword,
		...(oldRoot ? [oldRoot] : []),
		...(newRoot ? [newRoot] : []),
	];
	const env: Record<string, string> = {
		[NEW_PASSWORD_ENV]: newPassword,
		[OLD_PASSWORD_ENV]: oldPassword,
		...(oldRoot && newRoot
			? { [OLD_ROOT_PASSWORD_ENV]: oldRoot, [NEW_ROOT_PASSWORD_ENV]: newRoot }
			: {}),
	};
	const ref = workloadRef(await loadServiceContext(ctx.deps.db, row.id));
	let raw: unknown;
	try {
		raw = await hub.call(
			nodeId,
			{
				kind: "workload.exec",
				ref,
				command: passwordChangeCommand(db.engine),
				timeoutSec: CHANGE_TIMEOUT_SEC,
				env,
			},
			{ timeoutMs: (CHANGE_TIMEOUT_SEC + 30) * 1000 },
		);
	} catch (err) {
		const message =
			err instanceof AppError
				? redactValues(err.message, everySecret)
				: "The server could not be reached.";
		if (!(err instanceof AppError))
			log.error({ err, serviceId: row.id }, "password change call failed");
		throw new AppError(
			"RUNTIME_ERROR",
			`The password was not changed. ${message} The stored password is unchanged.`,
		);
	}
	const result = ExecResultSchema.safeParse(raw);
	if (!result.success) {
		throw new AppError(
			"RUNTIME_ERROR",
			"The server answered in a way Berth does not understand. The stored password is unchanged, and the database may or may not have changed. Check the connection with the current password.",
		);
	}
	if (result.data.timedOut || result.data.exitCode !== 0) {
		const tail = redactValues(result.data.outputTail, everySecret).trim().slice(-TAIL_SHOWN_CHARS);
		log.warn(
			{
				serviceId: row.id,
				engine: db.engine,
				exitCode: result.data.exitCode,
				timedOut: result.data.timedOut,
			},
			"password change refused by the database",
		);
		throw new AppError(
			"RUNTIME_ERROR",
			`The database did not accept the new password${result.data.timedOut ? " in time" : ""}, so nothing was changed and the stored password is unchanged.${tail ? ` It said: ${tail}` : ""}`,
		);
	}

	await storeWithRetry(ctx, row, envelopes, db.engine, names.root !== null);

	const redeploy = await redeployIfNeeded(ctx, row.id, db.engine);
	return { engine: db.engine, secretNames: envelopes.map((e) => e.name), redeploy };
}

type NewEnvelope = { id: string; name: string; value: Envelope };

async function storeWithRetry(
	ctx: OrgContext,
	row: { id: string; name: string; environmentId: string },
	envelopes: NewEnvelope[],
	engine: string,
	rootToo: boolean,
): Promise<void> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt++) {
		try {
			await ctx.withTx(async (tx, repo) => {
				for (const e of envelopes) {
					await repo.update(
						secret,
						{ value: e.value, updatedAt: new Date() },
						and(eq(secret.id, e.id), eq(secret.environmentId, row.environmentId)),
					);
				}
				await audit.record(
					ctx,
					{
						action: "database.password_rotate",
						resourceType: "service",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { engine, secretNames: envelopes.map((e) => e.name), rootToo },
					},
					tx,
				);
			});
			return;
		} catch (err) {
			lastError = err;
			log.error({ err, serviceId: row.id, attempt }, "storing the rotated password failed");
			if (attempt < STORE_ATTEMPTS) await sleep(STORE_RETRY_MS * attempt);
		}
	}
	log.error(
		{ err: lastError, serviceId: row.id, secretNames: envelopes.map((e) => e.name) },
		"the database password changed but the secret store could not be updated",
	);
	throw new AppError(
		"INTERNAL",
		`The password was changed inside the database, but Berth could not save the new value (secrets ${envelopes.map((e) => e.name).join(", ")}). The stored value is now out of date and apps cannot connect. Set the new password on the database yourself, to the value you want, and update the secret to match. Open the database terminal to do it.`,
	);
}

async function redeployIfNeeded(
	ctx: OrgContext,
	serviceId: string,
	engine: DatabaseEngine,
): Promise<PasswordRotation["redeploy"]> {
	if (!needsRedeployAfterPasswordChange(engine)) return { state: "not_needed" };
	try {
		const { deploymentId } = await getDeployEngine().deploy({
			serviceId,
			trigger: { type: "manual", userId: ctx.user.id },
		});
		return { state: "queued", deploymentId };
	} catch (err) {
		log.error({ err, serviceId }, "queueing the redeploy after a password change failed");
		return {
			state: "failed",
			error:
				err instanceof AppError
					? err.message
					: "The redeploy could not be queued. Deploy the database again so it picks up the new password.",
		};
	}
}
