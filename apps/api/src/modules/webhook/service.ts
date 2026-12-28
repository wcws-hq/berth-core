import { appendAudit, type Database, service, webhookDelivery } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type DeployEngine, type DeployTrigger, newId, pushTouchesWatchPaths } from "@wcws/shared";
import { and, eq, gt, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { type NormalizedEvent, normalizeBranch, normalizeRepoUrl } from "./events";

const log = getLogger("webhook");

export type ProviderRef = { id: string; organizationId: string; kind: string };
export type DeliveryOutcome = {
	status: "processed" | "ignored" | "failed";
	triggered: number;
	error?: string;
};

type ServiceRow = typeof service.$inferSelect;

/** Thrown when the deploy engine has not been wired yet; the route answers 503 so the provider retries. */
export class EngineUnavailableError extends Error {
	constructor() {
		super("deploy engine is not available");
		this.name = "EngineUnavailableError";
	}
}

export type Delivery = { deliveryId: string; event: string; payloadHash: string };

/** A captured body is not run again within this window, whatever delivery id the replay carries. */
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * First writer wins; false means this delivery id was already seen, or the identical payload was
 * already accepted from this provider in the last 24 hours (a replay with a fresh header-only id).
 * Failed deliveries do not block a resend of the same payload.
 */
export async function recordDelivery(
	db: Database,
	provider: ProviderRef,
	delivery: Delivery,
): Promise<boolean> {
	return db.transaction(async (tx) => {
		// Serialise identical payloads of one provider so two concurrent replays cannot both pass.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`${provider.id}:${delivery.payloadHash}`}))`,
		);
		const replay = await tx
			.select({ id: webhookDelivery.id })
			.from(webhookDelivery)
			.where(
				and(
					eq(webhookDelivery.gitProviderId, provider.id),
					eq(webhookDelivery.payloadHash, delivery.payloadHash),
					ne(webhookDelivery.status, "failed"),
					gt(webhookDelivery.receivedAt, new Date(Date.now() - REPLAY_WINDOW_MS)),
				),
			)
			.limit(1);
		if (replay.length > 0) return false;
		const inserted = await tx
			.insert(webhookDelivery)
			.values({
				id: newId("whd"),
				organizationId: provider.organizationId,
				gitProviderId: provider.id,
				deliveryId: delivery.deliveryId,
				event: delivery.event,
				payloadHash: delivery.payloadHash,
			})
			.onConflictDoNothing({ target: [webhookDelivery.gitProviderId, webhookDelivery.deliveryId] })
			.returning({ id: webhookDelivery.id });
		return inserted.length > 0;
	});
}

export async function finishDelivery(
	db: Database,
	provider: ProviderRef,
	deliveryId: string,
	outcome: DeliveryOutcome,
): Promise<void> {
	await db
		.update(webhookDelivery)
		.set({ status: outcome.status, error: outcome.error ?? null })
		.where(
			and(
				eq(webhookDelivery.gitProviderId, provider.id),
				eq(webhookDelivery.deliveryId, deliveryId),
			),
		);
}

/** Forget a delivery that could not be handled for a transient reason, so the provider's retry is processed. */
export async function forgetDelivery(
	db: Database,
	provider: ProviderRef,
	deliveryId: string,
): Promise<void> {
	await db
		.delete(webhookDelivery)
		.where(
			and(
				eq(webhookDelivery.gitProviderId, provider.id),
				eq(webhookDelivery.deliveryId, deliveryId),
			),
		);
}

/** True for services that already have a preview child for this pull request number. */
const hasPreview = (pullRequest: number): SQL =>
	sql`exists (select 1 from service p where p.preview_of_id = ${service.id} and p.preview_number = ${pullRequest})`;

/** Services of the provider's organization that clone through this provider, previews excluded. */
async function candidateServices(
	db: Database,
	provider: ProviderRef,
	extra: SQL | undefined,
): Promise<ServiceRow[]> {
	return db
		.select()
		.from(service)
		.where(
			and(
				eq(service.organizationId, provider.organizationId),
				eq(service.kind, "app"),
				isNull(service.previewOfId),
				sql`${service.spec} -> 'source' ->> 'type' = 'git'`,
				sql`${service.spec} -> 'source' ->> 'gitProviderId' = ${provider.id}`,
				extra,
			),
		);
}

function trackedBranch(row: ServiceRow): { repo: string | null; branch: string } | null {
	const source = row.spec.source;
	if (source.type !== "git") return null;
	return { repo: normalizeRepoUrl(source.repoUrl), branch: normalizeBranch(source.ref) };
}

const matchesRepo = (row: ServiceRow, repoUrls: readonly string[]): boolean => {
	const tracked = trackedBranch(row);
	if (!tracked?.repo) return false;
	return repoUrls.some((u) => normalizeRepoUrl(u) === tracked.repo);
};

function engineOrThrow(engine: DeployEngine | null): DeployEngine {
	if (!engine) throw new EngineUnavailableError();
	return engine;
}

/**
 * Turn one authenticated, de-duplicated delivery into engine calls. Failures of individual services
 * are recorded and do not stop the others; an unavailable engine aborts so the delivery can be retried.
 */
export async function handleEvent(
	db: Database,
	engine: DeployEngine | null,
	provider: ProviderRef,
	deliveryId: string,
	event: NormalizedEvent,
): Promise<DeliveryOutcome> {
	if (event.kind === "ignored") return { status: "ignored", triggered: 0 };
	let triggered = 0;
	let failures = 0;

	const attempt = async (
		row: ServiceRow,
		work: () => Promise<Record<string, unknown>>,
		action: string,
	) => {
		try {
			const metadata = await work();
			await appendAudit(db, {
				organizationId: provider.organizationId,
				actorType: "system",
				actorLabel: `webhook:${provider.kind}`,
				action,
				resourceType: "service",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { deliveryId, gitProviderId: provider.id, ...metadata },
			});
			triggered++;
		} catch (err) {
			if (err instanceof EngineUnavailableError) throw err;
			failures++;
			log.error({ err, serviceId: row.id, deliveryId }, "webhook-triggered action failed");
		}
	};

	if (event.kind === "push") {
		const rows = (await candidateServices(db, provider, eq(service.autoDeploy, true))).filter(
			(r) => r.desiredState === "running" && matchesRepo(r, event.repoUrls),
		);
		for (const row of rows) {
			const tracked = trackedBranch(row);
			const ref = event.refs.find((r) => r.branch === tracked?.branch);
			if (!ref) continue;
			const watchPaths = row.spec.source.type === "git" ? row.spec.source.watchPaths : undefined;
			const decision = pushTouchesWatchPaths(event.changedFiles, watchPaths);
			if (!decision.deploy) {
				log.info(
					{ serviceId: row.id, deliveryId, branch: ref.branch },
					"push skipped: no changed file matches the watch paths",
				);
				try {
					await appendAudit(db, {
						organizationId: provider.organizationId,
						actorType: "system",
						actorLabel: `webhook:${provider.kind}`,
						action: "webhook.skipped",
						resourceType: "service",
						resourceId: row.id,
						resourceName: row.name,
						metadata: {
							deliveryId,
							gitProviderId: provider.id,
							branch: ref.branch,
							commit: ref.commit,
							reason: "no-watch-path-match",
							fileCount: event.changedFiles?.length ?? 0,
						},
					});
				} catch (err) {
					failures++;
					log.error({ err, serviceId: row.id, deliveryId }, "recording a skipped push failed");
				}
				continue;
			}
			const trigger: DeployTrigger = {
				type: "webhook",
				providerId: provider.id,
				deliveryId,
				...(ref.commit ? { commit: ref.commit } : {}),
			};
			await attempt(
				row,
				async () => {
					const { deploymentId } = await engineOrThrow(engine).deploy({
						serviceId: row.id,
						trigger,
					});
					return {
						deploymentId,
						branch: ref.branch,
						commit: ref.commit,
						...(decision.reason === "unknown-files" ? { watchPaths: "unknown-files" } : {}),
					};
				},
				"webhook.deploy",
			);
		}
	} else {
		if (event.action === "deploy" && !event.sameRepo) {
			return { status: "ignored", triggered: 0 };
		}
		// Removal also covers services whose previews were switched off while the pull request was open.
		const rows = (
			await candidateServices(
				db,
				provider,
				event.action === "deploy"
					? eq(service.previewsEnabled, true)
					: or(eq(service.previewsEnabled, true), hasPreview(event.number)),
			)
		).filter(
			(r) =>
				(event.action === "remove" || r.desiredState === "running") &&
				matchesRepo(r, event.repoUrls) &&
				trackedBranch(r)?.branch === event.baseBranch,
		);
		for (const row of rows) {
			if (event.action === "deploy") {
				const trigger: DeployTrigger = {
					type: "preview",
					providerId: provider.id,
					deliveryId,
					...(event.commit ? { commit: event.commit } : {}),
				};
				await attempt(
					row,
					async () => {
						const result = await engineOrThrow(engine).deployPreview({
							serviceId: row.id,
							pullRequest: event.number,
							ref: event.headBranch,
							...(event.commit ? { commit: event.commit } : {}),
							trigger,
						});
						return {
							deploymentId: result.deploymentId,
							previewServiceId: result.serviceId,
							pullRequest: event.number,
							commit: event.commit,
						};
					},
					"webhook.preview_deploy",
				);
			} else {
				await attempt(
					row,
					async () => {
						await engineOrThrow(engine).removePreview({
							serviceId: row.id,
							pullRequest: event.number,
						});
						return { pullRequest: event.number };
					},
					"webhook.preview_remove",
				);
			}
		}
	}

	if (failures > 0) return { status: "failed", triggered, error: `${failures} action(s) failed` };
	return { status: triggered > 0 ? "processed" : "ignored", triggered };
}
