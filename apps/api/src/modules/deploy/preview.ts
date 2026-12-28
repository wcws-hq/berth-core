import { appendAudit, type Database, service, type Tx } from "@wcws/db";
import {
	AppError,
	type DeployTrigger,
	HOSTNAME_RE,
	newId,
	type ServiceSpec,
	SLUG_RE,
} from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { pgCode } from "../../errors";
import { specHash } from "../service/service";
import { loadServiceContext } from "./context";
import type { DeployService } from "./engine";
import type { OnQueued } from "./queue";
import { toQueueTrigger } from "./state";

/** Runs in the transaction that deletes the preview service (the caller's audit entry). */
export type OnPreviewRemoved = (
	tx: Tx,
	removed: { serviceId: string; name: string },
) => Promise<void>;

const MAX_NAME = 48;

/** `<service>-pr-<n>`, shortened at the service name so the suffix always survives. */
function previewName(baseName: string, pullRequest: number): string {
	const suffix = `-pr-${pullRequest}`;
	const head = baseName.slice(0, MAX_NAME - suffix.length).replace(/-+$/, "");
	return `${head}${suffix}`;
}

/** `pr-<n>.<host>`; the bare `localhost` becomes `pr-<n>.localhost`, which resolves to loopback too. */
function previewHost(host: string, pullRequest: number): string {
	const next = `pr-${pullRequest}.${host}`;
	if (!HOSTNAME_RE.test(next)) {
		throw new AppError(
			"BAD_REQUEST",
			`The preview host for ${host} would be longer than DNS allows.`,
		);
	}
	return next;
}

function previewSpec(parent: ServiceSpec, pullRequest: number, ref: string): ServiceSpec {
	if (parent.source.type !== "git") {
		throw new AppError("BAD_REQUEST", "Previews need a service that builds from a git repository.");
	}
	if (parent.database) throw new AppError("BAD_REQUEST", "Databases have no previews.");
	return {
		...parent,
		source: { ...parent.source, ref },
		// A preview has its own hosts, so the parent's certificate, redirects and published host ports (which would
		// collide with the parent on the same node) do not carry over. A wildcard has no `pr-<n>.` form, so it does not
		// either. Basic auth, config files and DNS providers do.
		domains: parent.domains
			.filter((d) => d.wildcard !== true)
			.map(({ certificateId: _certificate, ...d }) => ({
				...d,
				host: previewHost(d.host, pullRequest),
			})),
		redirects: [],
		wwwRedirect: "none",
		ports: parent.ports.map(({ publish: _publish, ...p }) => p),
	};
}

export async function deployPreview(
	engine: DeployService,
	db: Database,
	input: {
		serviceId: string;
		pullRequest: number;
		ref: string;
		commit?: string;
		trigger: DeployTrigger;
	},
	onQueued?: OnQueued,
): Promise<{ deploymentId: string; serviceId: string }> {
	if (!Number.isInteger(input.pullRequest) || input.pullRequest < 1) {
		throw new AppError("BAD_REQUEST", "The pull request number must be a positive integer.");
	}
	const parent = await loadServiceContext(db, input.serviceId);
	if (parent.svc.previewOfId) {
		throw new AppError("BAD_REQUEST", "A preview service cannot have previews of its own.");
	}
	const spec = previewSpec(parent.svc.spec, input.pullRequest, input.ref);
	const name = previewName(parent.svc.name, input.pullRequest);
	if (!SLUG_RE.test(name))
		throw new AppError("BAD_REQUEST", "The preview name is not a valid slug.");
	const base = toQueueTrigger(input.trigger);

	const previewId = await db.transaction(async (tx) => {
		// Serialise concurrent deliveries for the same parent so one pull request maps to one service.
		await tx
			.select({ id: service.id })
			.from(service)
			.where(eq(service.id, parent.svc.id))
			.for("update");
		const existing = (
			await tx
				.select()
				.from(service)
				.where(
					and(
						eq(service.organizationId, parent.organizationId),
						eq(service.previewOfId, parent.svc.id),
						eq(service.previewNumber, input.pullRequest),
					),
				)
				.limit(1)
		)[0];
		if (existing) {
			if (specHash(existing.spec) !== specHash(spec)) {
				await tx
					.update(service)
					.set({ spec, updatedAt: new Date() })
					.where(eq(service.id, existing.id));
			}
			return existing.id;
		}
		const id = newId("svc");
		try {
			await tx.insert(service).values({
				id,
				organizationId: parent.organizationId,
				environmentId: parent.svc.environmentId,
				name,
				kind: "app",
				spec,
				nodeId: spec.nodeId,
				desiredState: "running",
				autoDeploy: false,
				previewOfId: parent.svc.id,
				previewNumber: input.pullRequest,
				createdBy: base.userId,
			});
		} catch (err) {
			if (pgCode(err) === "23505") {
				throw new AppError(
					"CONFLICT",
					`A service named ${name} already exists in this environment.`,
				);
			}
			throw err;
		}
		await appendAudit(tx, {
			organizationId: parent.organizationId,
			actorType: "system",
			action: "service.create",
			resourceType: "service",
			resourceId: id,
			resourceName: name,
			metadata: { preview: true, parentServiceId: parent.svc.id, pullRequest: input.pullRequest },
		});
		return id;
	});

	const queued = await engine.queue(
		{
			serviceId: previewId,
			trigger: { ...base, kind: "preview", commit: input.commit ?? base.commit },
			note: `Preview of pull request ${input.pullRequest}`,
		},
		onQueued,
	);
	return { deploymentId: queued.deploymentId, serviceId: previewId };
}

export async function removePreview(
	engine: DeployService,
	db: Database,
	input: { serviceId: string; pullRequest: number },
	onRemoved?: OnPreviewRemoved,
): Promise<void> {
	const parent = await loadServiceContext(db, input.serviceId);
	const preview = (
		await db
			.select()
			.from(service)
			.where(
				and(
					eq(service.organizationId, parent.organizationId),
					eq(service.previewOfId, parent.svc.id),
					eq(service.previewNumber, input.pullRequest),
				),
			)
			.limit(1)
	)[0];
	if (!preview) return;
	await engine.teardown(preview.id, { purgeVolumes: true, force: true });
	await db.transaction(async (tx) => {
		const removed = await tx
			.delete(service)
			.where(eq(service.id, preview.id))
			.returning({ id: service.id });
		if (removed.length === 0) return;
		if (onRemoved) return onRemoved(tx, { serviceId: preview.id, name: preview.name });
		await appendAudit(tx, {
			organizationId: parent.organizationId,
			actorType: "system",
			action: "service.delete",
			resourceType: "service",
			resourceId: preview.id,
			resourceName: preview.name,
			metadata: { preview: true, parentServiceId: parent.svc.id, pullRequest: input.pullRequest },
		});
	});
}
