import { type Database, environment, organization, project, service } from "@wcws/db";
import { AppError, type WorkloadRef } from "@wcws/shared";
import { eq } from "drizzle-orm";

type ServiceRow = typeof service.$inferSelect;

export type ServiceContext = {
	svc: ServiceRow;
	organizationId: string;
	orgSlug: string;
	projectId: string;
	projectSlug: string;
	environmentSlug: string;
};

/**
 * Service with the slugs a node needs to place it. The engine is addressed by service id only (webhooks,
 * templates), so the organization is taken from the row itself; callers that act for a user have
 * already proven the service belongs to the user's organization.
 */
export async function loadServiceContext(db: Database, serviceId: string): Promise<ServiceContext> {
	const row = (
		await db
			.select({
				svc: service,
				orgSlug: organization.slug,
				projectId: project.id,
				projectSlug: project.slug,
				environmentSlug: environment.slug,
			})
			.from(service)
			.innerJoin(environment, eq(environment.id, service.environmentId))
			.innerJoin(project, eq(project.id, environment.projectId))
			.innerJoin(organization, eq(organization.id, service.organizationId))
			.where(eq(service.id, serviceId))
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "Service not found");
	return { ...row, organizationId: row.svc.organizationId };
}

/** The workload id on nodes is the service id (metrics map heartbeats back to services with it). */
export function workloadRef(ctx: ServiceContext): WorkloadRef {
	return {
		workloadId: ctx.svc.id,
		orgSlug: ctx.orgSlug,
		projectSlug: ctx.projectSlug,
		environmentSlug: ctx.environmentSlug,
		name: ctx.svc.name,
	};
}
