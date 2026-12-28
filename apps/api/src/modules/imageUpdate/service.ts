import type { Keyring } from "@wcws/crypto";
import { type Database, node, service, serviceImageCheck } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	AppError,
	compareImageDigests,
	ImageCheckResultSchema,
	type ImageUpdateView,
	releaseNotesUrl,
	splitImageReference,
	tagKind,
} from "@wcws/shared";
import { and, eq, inArray } from "drizzle-orm";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { resolveImagePullAuth } from "../deploy/credentials";
import { getAgentHub } from "../gateway/hub";

const log = getLogger("imageUpdate");

export type ImageCheckDeps = { db: Database; keyring: Keyring };

type ServiceRow = typeof service.$inferSelect;
type CheckRow = typeof serviceImageCheck.$inferSelect;
type NodeFacts = Pick<typeof node.$inferSelect, "runtime" | "capabilities">;

/** One node answers within this; the agent's own request timeouts are shorter, so this is the backstop. */
const CALL_TIMEOUT_MS = 60_000;

/** The image reference of a service that runs a prebuilt image, or null for a service built from source. */
function prebuiltImage(row: Pick<ServiceRow, "spec">): string | null {
	return row.spec.source.type === "image" ? row.spec.source.image : null;
}

type Blocker = { state: "unsupported" | "too_old"; message: string };

/** Why a service cannot be checked at all, before any node is asked. Null when it can. */
function blockerOf(image: string, target: NodeFacts | undefined): Blocker | null {
	const ref = splitImageReference(image);
	if (!ref) {
		return {
			state: "unsupported",
			message: "This image reference is not one a registry can be asked about.",
		};
	}
	if (ref.digest) {
		return {
			state: "unsupported",
			message: "This image is pinned to a digest, so it cannot change.",
		};
	}
	if (!target) return { state: "unsupported", message: "This service is not placed on a server." };
	if (target.runtime !== "docker") {
		return {
			state: "unsupported",
			message: "Image update checks need a Docker server. They are not available on Kubernetes.",
		};
	}
	if (!target.capabilities.includes("imageCheck")) {
		return {
			state: "too_old",
			message: "This server's agent is too old to check for image updates. Update the agent first.",
		};
	}
	return null;
}

function toView(
	image: string,
	blocked: Blocker | null,
	stored: CheckRow | undefined,
): ImageUpdateView {
	const base = { image, tag: tagKind(image) } as const;
	if (blocked) {
		return { ...base, ...blocked, checkedAt: null, releaseNotesUrl: null };
	}
	// A check made for another image (the tag was edited since) says nothing about this one.
	if (!stored || stored.image !== image) {
		return { ...base, state: "unchecked", checkedAt: null, message: null, releaseNotesUrl: null };
	}
	return {
		...base,
		state: stored.status,
		checkedAt: stored.checkedAt.toISOString(),
		message: stored.message,
		releaseNotesUrl: stored.releaseNotesUrl,
	};
}

/**
 * What the screens show for each of `rows` that runs a prebuilt image, by service id. A service built from source has
 * no entry. Two queries for the whole page: the stored checks and the nodes the services run on.
 */
export async function imageUpdateViews(
	db: Database,
	organizationId: string,
	rows: readonly ServiceRow[],
): Promise<Map<string, ImageUpdateView>> {
	const images = rows.flatMap((r) => {
		const image = prebuiltImage(r);
		return image === null ? [] : [{ row: r, image }];
	});
	if (images.length === 0) return new Map();
	const ids = images.map((i) => i.row.id);
	const nodeIds = [...new Set(images.flatMap((i) => (i.row.nodeId ? [i.row.nodeId] : [])))];
	const [checks, nodes] = await Promise.all([
		db
			.select()
			.from(serviceImageCheck)
			.where(
				and(
					eq(serviceImageCheck.organizationId, organizationId),
					inArray(serviceImageCheck.serviceId, ids),
				),
			),
		nodeIds.length === 0
			? []
			: db
					.select({ id: node.id, runtime: node.runtime, capabilities: node.capabilities })
					.from(node)
					.where(and(eq(node.organizationId, organizationId), inArray(node.id, nodeIds))),
	]);
	const checkById = new Map(checks.map((c) => [c.serviceId, c]));
	const nodeById = new Map(nodes.map((n) => [n.id, n]));
	return new Map(
		images.map(({ row, image }) => [
			row.id,
			toView(
				image,
				blockerOf(image, row.nodeId ? nodeById.get(row.nodeId) : undefined),
				checkById.get(row.id),
			),
		]),
	);
}

type Answer = Pick<CheckRow, "status" | "message" | "releaseNotesUrl">;

const failed = (message: string): Answer => ({ status: "failed", message, releaseNotesUrl: null });

/** Ask the service's node to compare what it runs with what the registry serves. Never throws: a failure is an answer. */
async function askNode(
	deps: ImageCheckDeps,
	svc: ServiceRow,
	image: string,
	nodeId: string,
): Promise<Answer> {
	const hub = getAgentHub();
	if (!hub.isOnline(nodeId))
		return failed("The server is offline, so the registry could not be asked.");
	try {
		const pullAuth = await resolveImagePullAuth(
			deps.db,
			deps.keyring,
			svc.organizationId,
			svc.spec.source.type === "image" ? svc.spec.source.registryId : undefined,
			image,
		);
		const ref = workloadRef(await loadServiceContext(deps.db, svc.id));
		const raw = await hub.call(
			nodeId,
			{ kind: "image.check", image, ref, ...(pullAuth ? { pullAuth } : {}) },
			{ timeoutMs: CALL_TIMEOUT_MS },
		);
		const parsed = ImageCheckResultSchema.safeParse(raw);
		if (!parsed.success) return failed("The server sent an answer that could not be read.");
		const { localDigests, remoteDigest, sourceLabel } = parsed.data;
		const verdict = compareImageDigests(localDigests, remoteDigest);
		if (verdict === "unknown") {
			return {
				status: "unknown",
				message:
					"The server has no registry digest for this image, so it cannot tell whether it is current. Updating pulls it from the registry.",
				releaseNotesUrl: null,
			};
		}
		return { status: verdict, message: null, releaseNotesUrl: releaseNotesUrl(image, sourceLabel) };
	} catch (err) {
		if (err instanceof AppError) return failed(scrubString(err.message));
		log.error({ err, serviceId: svc.id }, "image update check crashed");
		return failed("The check failed. See the server logs.");
	}
}

/**
 * Check one service now and store the answer, replacing the previous one. A service that cannot be checked (a digest, a
 * Kubernetes node, an agent without the capability) gets its reason back and nothing is stored or sent.
 */
export async function checkServiceImage(
	deps: ImageCheckDeps,
	svc: ServiceRow,
	now: Date = new Date(),
): Promise<ImageUpdateView> {
	const image = prebuiltImage(svc);
	if (image === null) {
		throw new AppError(
			"BAD_REQUEST",
			"Only a service that runs a prebuilt image can be checked for updates.",
		);
	}
	const nodeId = svc.nodeId ?? svc.spec.nodeId;
	const target = (
		await deps.db
			.select({ runtime: node.runtime, capabilities: node.capabilities })
			.from(node)
			.where(and(eq(node.id, nodeId), eq(node.organizationId, svc.organizationId)))
			.limit(1)
	)[0];
	const blocked = blockerOf(image, target);
	if (blocked) return toView(image, blocked, undefined);
	const answer = await askNode(deps, svc, image, nodeId);
	const values = { ...answer, image, checkedAt: now };
	const [stored] = await deps.db
		.insert(serviceImageCheck)
		.values({ serviceId: svc.id, organizationId: svc.organizationId, ...values })
		.onConflictDoUpdate({ target: serviceImageCheck.serviceId, set: values })
		.returning();
	return toView(image, null, stored);
}

/**
 * After a deployment succeeded: a service that has been checked before is checked again, so the badge does not outlive
 * the update it announced. A service nobody ever checked is left to the daily check.
 */
export async function recheckAfterDeploy(deps: ImageCheckDeps, serviceId: string): Promise<void> {
	const [known] = await deps.db
		.select({ serviceId: serviceImageCheck.serviceId })
		.from(serviceImageCheck)
		.where(eq(serviceImageCheck.serviceId, serviceId))
		.limit(1);
	if (!known) return;
	const [svc] = await deps.db.select().from(service).where(eq(service.id, serviceId)).limit(1);
	if (svc && prebuiltImage(svc) !== null) await checkServiceImage(deps, svc);
}
