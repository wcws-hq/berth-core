import { type ScopedRepo, secret, service, serviceRevision, type Tx, toEnvelope } from "@wcws/db";
import {
	AppError,
	newId,
	type ServiceSpec,
	type ServiceSpecInput,
	ServiceSpecSchema,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { assertNoErrors, evaluateSpec, serviceKind, specHash } from "../service/service";

/** Binds a ciphertext to its row and column; a copied envelope fails to decrypt anywhere else. */
export const secretValueAad = (id: string): string => `secret.value:${id}`;

export type NewSecret = { name: string; value: string };

/** Store secrets of one environment as envelopes. The values never leave this function. */
export async function insertSecrets(
	ctx: Pick<OrgContext, "deps" | "user">,
	repo: ScopedRepo,
	environmentId: string,
	secrets: readonly NewSecret[],
): Promise<void> {
	for (const s of secrets) {
		const id = newId("sec");
		await repo.insert(secret, {
			id,
			environmentId,
			name: s.name,
			value: toEnvelope(ctx.deps.keyring.encrypt(s.value, secretValueAad(id))),
			createdBy: ctx.user.id,
		});
	}
}

export type ProvisionedService = {
	id: string;
	name: string;
	revisionId: string;
	kind: "app" | "database";
	spec: ServiceSpec;
};

/**
 * The creation path every service goes through: the same policy evaluation as `service.create`
 * (node, registry, secrets and domains must exist and be allowed), the row, its first immutable
 * revision, and the audit entry, all inside the caller's transaction. Throws POLICY_VIOLATION
 * (nothing is written) when the spec is rejected. `allowMissingSecrets` tolerates referenced
 * secrets that do not exist yet (clones into an environment that does not have them) and
 * `allowMissingDatabases` the same for linked databases; every other violation still rejects the spec.
 */
export async function provisionService(
	ctx: OrgContext,
	tx: Tx,
	repo: ScopedRepo,
	input: {
		environmentId: string;
		name: string;
		spec: ServiceSpecInput;
		note: string;
		allowMissingSecrets?: boolean;
		/** Tolerates a database link whose database is created later in the same batch (a project import). */
		allowMissingDatabases?: boolean;
	},
): Promise<ProvisionedService> {
	const spec = ServiceSpecSchema.parse(input.spec);
	const { violations } = await evaluateSpec(ctx, repo, tx, input.environmentId, spec);
	const tolerated = new Set<string>([
		...(input.allowMissingSecrets ? ["SECRET_NOT_FOUND"] : []),
		...(input.allowMissingDatabases ? ["DATABASE_NOT_FOUND"] : []),
	]);
	assertNoErrors(violations.filter((v) => !tolerated.has(v.code)));

	const id = newId("svc");
	const revisionId = newId("rev");
	const kind = serviceKind(spec);
	await repo.insert(service, {
		id,
		environmentId: input.environmentId,
		name: input.name,
		kind,
		spec,
		nodeId: spec.nodeId,
		currentRevisionId: null,
		createdBy: ctx.user.id,
	});
	await repo.insert(serviceRevision, {
		id: revisionId,
		serviceId: id,
		number: 1,
		spec,
		specHash: specHash(spec),
		note: input.note,
		createdBy: ctx.user.id,
	});
	await repo.update(service, { currentRevisionId: revisionId }, eq(service.id, id));
	await audit.record(
		ctx,
		{
			action: "service.create",
			resourceType: "service",
			resourceId: id,
			resourceName: input.name,
			metadata: { environmentId: input.environmentId, kind, nodeId: spec.nodeId },
		},
		tx,
	);
	return { id, name: input.name, revisionId, kind, spec };
}

/**
 * A rejected spec rolled the whole transaction back, so its violation entry is written afterwards,
 * the same way `service.create` records the attempt.
 */
export async function recordPolicyViolation(
	ctx: OrgContext,
	attempted: string,
	resourceName: string,
	error: unknown,
): Promise<void> {
	if (!(error instanceof AppError) || error.code !== "POLICY_VIOLATION") return;
	await audit.record(ctx, {
		action: "policy.violation",
		resourceType: "service",
		resourceName,
		metadata: { attempted, codes: error.details?.codes ?? [] },
	});
}
