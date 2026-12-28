import { deployment, environment, node, project, service, serviceRevision } from "@wcws/db";
import {
	AppError,
	type DeploymentStatus,
	expectedAddressOf,
	hasErrors,
	type ImageScanSummary,
	type ImageUpdateView,
	newId,
	type ServiceSpec,
	ServiceSpecSchema,
	slug,
} from "@wcws/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { createSystemDnsLookup, type DnsLookup } from "../../dns-lookup";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { DnsRecords, hostsToFix, recordsAfterSave } from "../dnsProvider";
import { imageScanSummaries, imageScanView } from "../imageScan";
import { imageUpdateViews } from "../imageUpdate";
import { checkDomainDns } from "./domain-check";
import {
	assertNoErrors,
	databaseLinkAudit,
	evaluateSpec,
	serviceKind,
	specHash,
	updateServiceSpec,
} from "./service";

/** The machine's resolver, made on the first domain check. Tests replace it through `deps.dns`. */
let systemDns: DnsLookup | undefined;

const Id = z.object({ id: z.string().min(1).max(64) });
const EnvId = z.string().min(1).max(64);

const toDto = (r: typeof service.$inferSelect, revision: number | null) => ({
	id: r.id,
	environmentId: r.environmentId,
	name: r.name,
	kind: r.kind as "app" | "database",
	spec: r.spec,
	nodeId: r.nodeId,
	desiredState: r.desiredState as "running" | "stopped",
	autoDeploy: r.autoDeploy,
	previewsEnabled: r.previewsEnabled,
	currentRevisionId: r.currentRevisionId,
	currentRevision: revision,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

const toSummary = (
	r: {
		s: typeof service.$inferSelect;
		environmentName: string;
		environmentSlug: string;
		projectId: string;
		projectName: string;
		projectSlug: string;
	},
	lastDeployment: DeploymentStatus | null,
	imageUpdate: ImageUpdateView | null,
	imageScan: ImageScanSummary,
) => ({
	id: r.s.id,
	name: r.s.name,
	kind: r.s.kind as "app" | "database",
	/** Engine of a managed database, null for an app. */
	engine: r.s.spec.database?.engine ?? null,
	environmentId: r.s.environmentId,
	environmentName: r.environmentName,
	environmentSlug: r.environmentSlug,
	projectId: r.projectId,
	projectName: r.projectName,
	projectSlug: r.projectSlug,
	nodeId: r.s.nodeId,
	desiredState: r.s.desiredState as "running" | "stopped",
	/** Status of the most recent deployment, or null when the service was never deployed. */
	lastDeployment,
	/** Image update state of a service that runs a prebuilt image, null for one built from source. */
	imageUpdate,
	/** Vulnerability scan state of the service's image. */
	imageScan,
	replicas: r.s.spec.replicas,
	exposure: r.s.spec.exposure,
	source:
		r.s.spec.source.type === "image"
			? ({ type: "image", image: r.s.spec.source.image } as const)
			: r.s.spec.source.type === "upload"
				? ({ type: "upload", uploadId: r.s.spec.source.uploadId } as const)
				: ({ type: "git", repoUrl: r.s.spec.source.repoUrl, ref: r.s.spec.source.ref } as const),
	domains: r.s.spec.domains.map((d) => d.host),
	createdAt: iso(r.s.createdAt),
	updatedAt: iso(r.s.updatedAt),
});

export const serviceRouter = router({
	list: orgProcedure("service", "read")
		.input(
			PageInput.extend({
				environmentId: EnvId.optional(),
				projectId: EnvId.optional(),
				kind: z.enum(["app", "database"]).optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select({
					s: service,
					environmentName: environment.name,
					environmentSlug: environment.slug,
					projectId: project.id,
					projectName: project.name,
					projectSlug: project.slug,
				})
				.from(service)
				.innerJoin(environment, eq(environment.id, service.environmentId))
				.innerJoin(project, eq(project.id, environment.projectId))
				.where(
					ctx.repo.where(
						service,
						input.environmentId ? eq(service.environmentId, input.environmentId) : undefined,
						input.projectId ? eq(project.id, input.projectId) : undefined,
						input.kind ? eq(service.kind, input.kind) : undefined,
						keysetBefore(service.createdAt, service.id, input.cursor),
					),
				)
				.orderBy(desc(service.createdAt), desc(service.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.s.createdAt, r.s.id));
			const ids = page.items.map((r) => r.s.id);
			const latest =
				ids.length === 0
					? []
					: await ctx.deps.db
							.selectDistinctOn([deployment.serviceId], {
								serviceId: deployment.serviceId,
								status: deployment.status,
							})
							.from(deployment)
							.where(
								and(
									eq(deployment.organizationId, ctx.org.orgId),
									inArray(deployment.serviceId, ids),
								),
							)
							.orderBy(deployment.serviceId, desc(deployment.createdAt));
			const lastById = new Map(latest.map((d) => [d.serviceId, d.status as DeploymentStatus]));
			const [views, scanOf] = await Promise.all([
				imageUpdateViews(
					ctx.deps.db,
					ctx.org.orgId,
					page.items.map((r) => r.s),
				),
				imageScanSummaries(
					ctx.deps.db,
					ctx.org.orgId,
					page.items.map((r) => r.s),
				),
			]);
			return {
				items: page.items.map((r) =>
					toSummary(r, lastById.get(r.s.id) ?? null, views.get(r.s.id) ?? null, scanOf(r.s.id)),
				),
				nextCursor: page.nextCursor,
			};
		}),

	get: orgProcedure("service", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const rev = row.currentRevisionId
				? await ctx.repo.selectOne(serviceRevision, eq(serviceRevision.id, row.currentRevisionId))
				: undefined;
			const [views, scan] = await Promise.all([
				imageUpdateViews(ctx.deps.db, ctx.org.orgId, [row]),
				imageScanView(ctx.deps.db, row),
			]);
			return {
				...toDto(row, rev?.number ?? null),
				imageUpdate: views.get(row.id) ?? null,
				imageScan: scan,
			};
		}),

	/** Dry run of create/update: every violation (errors and warnings) without storing anything. */
	preflight: orgProcedure("service", "read")
		.input(z.object({ environmentId: EnvId, serviceId: EnvId.optional(), spec: ServiceSpecSchema }))
		.query(async ({ ctx, input }) => {
			const { violations } = await evaluateSpec(
				ctx,
				ctx.repo,
				ctx.deps.db,
				input.environmentId,
				input.spec,
				{
					excludeServiceId: input.serviceId,
				},
			);
			return { ok: !hasErrors(violations), violations };
		}),

	create: orgProcedure("service", "create")
		.input(z.object({ environmentId: EnvId, name: slug, spec: ServiceSpecSchema }))
		.mutation(async ({ ctx, input }) => {
			const { violations } = await evaluateSpec(
				ctx,
				ctx.repo,
				ctx.deps.db,
				input.environmentId,
				input.spec,
			);
			if (hasErrors(violations)) {
				await audit.record(ctx, {
					action: "policy.violation",
					resourceType: "service",
					resourceName: input.name,
					metadata: {
						attempted: "service.create",
						codes: violations.filter((v) => v.severity === "error").map((v) => v.code),
					},
				});
				assertNoErrors(violations);
			}
			const created = await ctx.withTx(async (tx, repo) => {
				const id = newId("svc");
				const revisionId = newId("rev");
				const row = await repo.insert(service, {
					id,
					environmentId: input.environmentId,
					name: input.name,
					kind: serviceKind(input.spec),
					spec: input.spec,
					nodeId: input.spec.nodeId,
					currentRevisionId: null,
					createdBy: ctx.user.id,
				});
				await repo.insert(serviceRevision, {
					id: revisionId,
					serviceId: id,
					number: 1,
					spec: input.spec,
					specHash: specHash(input.spec),
					note: "Created",
					createdBy: ctx.user.id,
				});
				const [linked] = await repo.update(
					service,
					{ currentRevisionId: revisionId },
					eq(service.id, id),
				);
				await audit.record(
					ctx,
					{
						action: "service.create",
						resourceType: "service",
						resourceId: id,
						resourceName: row.name,
						metadata: {
							environmentId: row.environmentId,
							kind: row.kind,
							nodeId: row.nodeId,
							...databaseLinkAudit(input.spec),
						},
					},
					tx,
				);
				return toDto(linked ?? row, 1);
			});
			return { ...created, dnsNotes: await recordsAfterSave(ctx, created) };
		}),

	/** Replaces the whole spec. A changed spec writes a new immutable revision; an identical one is a no-op. */
	update: orgProcedure("service", "update")
		.input(Id.extend({ spec: ServiceSpecSchema, note: z.string().max(280).default("") }))
		.mutation(async ({ ctx, input }) => {
			const applied = await updateServiceSpec(ctx, input.id, input.spec, input.note);
			const dnsNotes = await recordsAfterSave(ctx, applied.row);
			return { ...toDto(applied.row, applied.revision), dnsNotes };
		}),

	revisions: orgProcedure("service", "read")
		.input(PageInput.extend({ serviceId: EnvId }))
		.query(async ({ ctx, input }) => {
			found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
			const rows = await ctx.repo.query(serviceRevision, {
				where: [
					eq(serviceRevision.serviceId, input.serviceId),
					keysetBefore(serviceRevision.createdAt, serviceRevision.id, input.cursor),
				],
				orderBy: [desc(serviceRevision.createdAt), desc(serviceRevision.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return {
				items: page.items.map((r) => ({
					id: r.id,
					number: r.number,
					specHash: r.specHash,
					image: r.image,
					note: r.note,
					createdBy: r.createdBy,
					createdAt: iso(r.createdAt),
				})),
				nextCursor: page.nextCursor,
			};
		}),

	/**
	 * Look up the A and AAAA records of a domain and compare them with the public address of the service's node.
	 * Nothing is saved, and only public addresses are ever reported.
	 */
	checkDomain: orgProcedure("service", "read")
		.meta({ rateLimit: { name: "service.checkDomain", max: 30, windowSec: 60 } })
		.input(Id.extend({ host: z.string().min(1).max(253) }))
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const target = await ctx.repo.selectOne(node, eq(node.id, svc.nodeId ?? svc.spec.nodeId));
			systemDns ??= createSystemDnsLookup();
			const check = await checkDomainDns(
				input.host,
				target ? expectedAddressOf(target.info) : null,
				ctx.deps.dns ?? systemDns,
			);
			// What Berth could do about it at the DNS provider; only shown to people who may see the providers.
			const fix = ctx.perms.has("dnsProvider:read")
				? (
						await new DnsRecords({
							db: ctx.deps.db,
							keyring: ctx.deps.keyring,
							organizationId: ctx.org.orgId,
						}).plan(input.host.trim(), check.expected, hostsToFix(svc.spec, input.host).length > 0)
					).view
				: null;
			return { ...check, fix };
		}),

	revision: orgProcedure("service", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const r = found(
				await ctx.repo.selectOne(serviceRevision, eq(serviceRevision.id, input.id)),
				"Revision",
			);
			return {
				id: r.id,
				serviceId: r.serviceId,
				number: r.number,
				spec: r.spec as ServiceSpec,
				specHash: r.specHash,
				image: r.image,
				note: r.note,
				createdAt: iso(r.createdAt),
			};
		}),

	/** Webhook behaviour of a git-sourced service. Not part of the spec, so no revision is written. */
	setTriggers: orgProcedure("service", "update")
		.input(Id.extend({ autoDeploy: z.boolean(), previewsEnabled: z.boolean() }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const row = found(await repo.selectOne(service, eq(service.id, input.id)), "Service");
				const { source } = row.spec;
				if (
					(input.autoDeploy || input.previewsEnabled) &&
					!(source.type === "git" && source.gitProviderId)
				) {
					throw new AppError(
						"BAD_REQUEST",
						"Auto deploy and previews need a git source linked to a git provider",
					);
				}
				const [updated] = await repo.update(
					service,
					{
						autoDeploy: input.autoDeploy,
						previewsEnabled: input.previewsEnabled,
						updatedAt: new Date(),
					},
					eq(service.id, row.id),
				);
				await audit.record(
					ctx,
					{
						action: "service.update",
						resourceType: "service",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { autoDeploy: input.autoDeploy, previewsEnabled: input.previewsEnabled },
					},
					tx,
				);
				const revision = row.currentRevisionId
					? await repo.selectOne(serviceRevision, eq(serviceRevision.id, row.currentRevisionId))
					: undefined;
				return toDto(found(updated, "Service"), revision?.number ?? null);
			}),
		),
});
