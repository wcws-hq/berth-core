import {
	composeStack,
	type DbOrTx,
	environment,
	project,
	type ScopedRepo,
	secret,
	service,
	toEnvelope,
} from "@wcws/db";
import { AppError, type Permission, type ServiceSpec } from "@wcws/shared";
import {
	type ComposeImportResult,
	type ComposeIssue,
	convertCompose,
	unmaskDotenv,
} from "@wcws/templates";
import { and, eq, inArray } from "drizzle-orm";
import type { OrgContext } from "../../trpc";
import { found } from "../../util";
import { changedSpecKeys, specHash } from "../service/service";
import { insertSecrets, secretValueAad } from "../template/provision";
import type { ResolvedSource } from "./source";

export type StackRow = typeof composeStack.$inferSelect;
export type ServiceRow = typeof service.$inferSelect;

const stackEnvAad = (id: string): string => `compose_stack.env_text:${id}`;

export const encryptEnv = (ctx: Pick<OrgContext, "deps">, id: string, text: string) =>
	toEnvelope(ctx.deps.keyring.encrypt(text, stackEnvAad(id)));

export const decryptEnv = (ctx: Pick<OrgContext, "deps">, stack: StackRow): string =>
	ctx.deps.keyring.decrypt(stack.envText, stackEnvAad(stack.id));

export function requirePermission(ctx: Pick<OrgContext, "perms">, permission: Permission): void {
	if (!ctx.perms.has(permission)) {
		throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
}

/** Everything `convertCompose` needs that is not the file itself. */
export type StackContext = {
	projectSlug: string;
	slug: string;
	nodeId: string;
	namePrefix: string | null;
};

export function planStack(
	stack: StackContext,
	source: ResolvedSource,
	envText: string,
): ComposeImportResult {
	return convertCompose({
		yaml: source.yaml,
		envText,
		stackSlug: stack.slug,
		projectSlug: stack.projectSlug,
		nodeId: stack.nodeId,
		namePrefix: stack.namePrefix ?? undefined,
		...(source.git ? { git: source.git } : {}),
	});
}

/** One line per blocked construct, so the message alone says what to change. */
function summarizeIssues(issues: readonly ComposeIssue[]): string {
	const errors = issues.filter((i) => i.severity === "error");
	const shown = errors
		.slice(0, 5)
		.map((i) => `${i.construct}: ${i.reason}`)
		.join("; ");
	const more = errors.length > 5 ? ` (and ${errors.length - 5} more)` : "";
	return `The compose file cannot be applied: ${shown}${more}`;
}

export function assertPlanOk(plan: ComposeImportResult): void {
	if (!plan.ok) {
		throw new AppError("BAD_REQUEST", summarizeIssues(plan.issues), {
			issues: plan.issues.length,
		});
	}
}

/** The stack environment after an edit: masked credential lines keep their stored value. */
export function mergeEnvText(incoming: string | undefined, stored: string): string {
	if (incoming === undefined) return stored;
	const merged = unmaskDotenv(incoming, stored);
	if (merged.unresolved.length > 0) {
		throw new AppError(
			"BAD_REQUEST",
			`Enter a value for ${merged.unresolved.join(", ")}: the stored value cannot be kept for a new variable.`,
		);
	}
	return merged.text;
}

/**
 * Fields a compose file cannot express are the user's: placement, replicas, resources, domains, redirects,
 * basic auth and the published form of a port. A redeploy keeps them from the existing service instead of
 * resetting them to the converter's defaults.
 */
function keepUserOwned(next: ServiceSpec, existing: ServiceSpec): ServiceSpec {
	const ports = next.ports.map((p) => {
		const old = existing.ports.find(
			(e) => e.container === p.container && e.protocol === p.protocol,
		);
		return old?.publish ? { ...p, publish: old.publish } : p;
	});
	for (const old of existing.ports) {
		const present = ports.some((p) => p.container === old.container && p.protocol === old.protocol);
		const needed =
			old.publish !== undefined || existing.domains.some((d) => d.port === old.container);
		if (!present && needed) ports.push(old);
	}
	return {
		...next,
		nodeId: existing.nodeId,
		replicas: existing.replicas,
		resources: existing.resources,
		domains: existing.domains,
		redirects: existing.redirects,
		wwwRedirect: existing.wwwRedirect,
		...(existing.basicAuth ? { basicAuth: existing.basicAuth } : {}),
		exposure: existing.exposure,
		ports,
	};
}

export type StackChange =
	| { name: string; kind: "create"; spec: ServiceSpec }
	| { name: string; kind: "update"; spec: ServiceSpec; serviceId: string; changedKeys: string[] }
	| { name: string; kind: "unchanged"; spec: ServiceSpec; serviceId: string }
	| { name: string; kind: "remove"; serviceId: string };

/** What applying `plan` would do to the services the stack already owns. */
export function diffStack(
	plan: ComposeImportResult,
	existing: readonly ServiceRow[],
): StackChange[] {
	const byName = new Map(existing.map((s) => [s.name, s]));
	const changes: StackChange[] = [];
	for (const planned of plan.services) {
		const row = byName.get(planned.name);
		if (!row) {
			changes.push({ name: planned.name, kind: "create", spec: planned.spec });
			continue;
		}
		const spec = keepUserOwned(planned.spec, row.spec);
		changes.push(
			specHash(spec) === specHash(row.spec)
				? { name: planned.name, kind: "unchanged", spec, serviceId: row.id }
				: {
						name: planned.name,
						kind: "update",
						spec,
						serviceId: row.id,
						changedKeys: changedSpecKeys(row.spec, spec),
					},
		);
	}
	const kept = new Set(plan.services.map((s) => s.name));
	for (const row of existing) {
		if (!kept.has(row.name)) changes.push({ name: row.name, kind: "remove", serviceId: row.id });
	}
	return changes;
}

export type SecretChanges = { create: string[]; update: string[]; remove: string[] };

/** Which environment secrets the plan would create, change or no longer needs. Values are compared, never returned. */
export async function secretChanges(
	ctx: Pick<OrgContext, "deps">,
	repo: ScopedRepo,
	environmentId: string,
	stack: Pick<StackRow, "managedSecrets">,
	wanted: ReadonlyArray<{ name: string; value: string }>,
): Promise<SecretChanges> {
	const names = wanted.map((w) => w.name);
	const rows =
		names.length === 0
			? []
			: await repo.query(secret, {
					where: [eq(secret.environmentId, environmentId), inArray(secret.name, names)],
				});
	const byName = new Map(rows.map((r) => [r.name, r]));
	const managed = new Set(stack.managedSecrets);
	const out: SecretChanges = { create: [], update: [], remove: [] };
	for (const w of wanted) {
		const row = byName.get(w.name);
		if (!row) out.create.push(w.name);
		else if (!managed.has(w.name)) {
			throw new AppError(
				"CONFLICT",
				`The secret ${w.name} already exists in this environment and was not created by this stack.`,
			);
		} else if (ctx.deps.keyring.decrypt(row.value, secretValueAad(row.id)) !== w.value) {
			out.update.push(w.name);
		}
	}
	const keep = new Set(names);
	out.remove = stack.managedSecrets.filter((n) => !keep.has(n));
	return out;
}

/** Creates, updates and (when no remaining service of the environment uses them) removes the stack's secrets. */
export async function applySecrets(
	ctx: OrgContext,
	repo: ScopedRepo,
	environmentId: string,
	wanted: ReadonlyArray<{ name: string; value: string }>,
	changes: SecretChanges,
): Promise<string[]> {
	if (changes.create.length > 0) requirePermission(ctx, "secret:create");
	if (changes.update.length > 0) requirePermission(ctx, "secret:update");
	const values = new Map(wanted.map((w) => [w.name, w.value]));
	await insertSecrets(
		ctx,
		repo,
		environmentId,
		changes.create.map((name) => ({ name, value: values.get(name) ?? "" })),
	);
	for (const name of changes.update) {
		const row = found(
			await repo.selectOne(secret, eq(secret.environmentId, environmentId), eq(secret.name, name)),
			"Secret",
		);
		await repo.update(
			secret,
			{
				value: toEnvelope(ctx.deps.keyring.encrypt(values.get(name) ?? "", secretValueAad(row.id))),
				updatedAt: new Date(),
			},
			eq(secret.id, row.id),
		);
	}
	const stillManaged = new Set(wanted.map((w) => w.name));
	for (const name of changes.remove) {
		if (await referencedInEnvironment(repo, environmentId, name)) stillManaged.add(name);
		else await repo.remove(secret, eq(secret.environmentId, environmentId), eq(secret.name, name));
	}
	return [...stillManaged].sort();
}

/** True when a service of the environment still points at the secret name (in any spec field). */
export async function referencedInEnvironment(
	repo: ScopedRepo,
	environmentId: string,
	secretName: string,
): Promise<boolean> {
	const rows = await repo.select(service, eq(service.environmentId, environmentId));
	const needle = `"secretName":${JSON.stringify(secretName)}`;
	return rows.some((r) => JSON.stringify(r.spec).includes(needle));
}

export async function loadStack(repo: ScopedRepo, id: string): Promise<StackRow> {
	return found(await repo.selectOne(composeStack, eq(composeStack.id, id)), "Stack");
}

export async function stackContext(
	repo: ScopedRepo,
	stack: StackRow,
): Promise<{ environment: typeof environment.$inferSelect; project: typeof project.$inferSelect }> {
	const env = found(
		await repo.selectOne(environment, eq(environment.id, stack.environmentId)),
		"Environment",
	);
	const proj = found(await repo.selectOne(project, eq(project.id, env.projectId)), "Project");
	return { environment: env, project: proj };
}

export async function stackServices(repo: ScopedRepo, stackId: string): Promise<ServiceRow[]> {
	return repo.query(service, {
		where: [eq(service.stackId, stackId)],
		orderBy: [service.createdAt, service.id],
	});
}

/** Names already taken in the environment by services that are not part of this stack. */
export async function nameConflicts(
	db: DbOrTx,
	repo: ScopedRepo,
	environmentId: string,
	names: readonly string[],
	ownStackId: string | null,
): Promise<string[]> {
	if (names.length === 0) return [];
	const rows = await db
		.select({ name: service.name, stackId: service.stackId })
		.from(service)
		.where(
			and(
				repo.where(service, eq(service.environmentId, environmentId)),
				inArray(service.name, [...names]),
			),
		);
	return rows.filter((r) => ownStackId === null || r.stackId !== ownStackId).map((r) => r.name);
}
