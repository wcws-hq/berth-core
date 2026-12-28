import { type Database, deployment, node, type service, serviceImageScan } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	AppError,
	type ImageScanSummary,
	type ImageScanView,
	sumCounts,
	type VulnFinding,
	VulnScanResultSchema,
} from "@wcws/shared";
import { and, desc, eq, inArray, isNotNull, lt, ne, or } from "drizzle-orm";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { getAgentHub } from "../gateway/hub";

const log = getLogger("imageScan");

type ServiceRow = typeof service.$inferSelect;
type ScanRow = typeof serviceImageScan.$inferSelect;
type NodeFacts = Pick<typeof node.$inferSelect, "runtime" | "capabilities">;

/** The scanner's own limit is ten minutes; a node also pulls it and writes the image out first. */
const CALL_TIMEOUT_MS = 11 * 60_000;
/** A scan that has been running longer than this was cut off, by a restart of the control plane or of the node. */
export const RUNNING_STALE_MS = 13 * 60_000;

const settling = new Set<Promise<void>>();

/** Resolves when every scan started so far has ended. For tests and shutdown. */
export async function settleScans(): Promise<void> {
	while (settling.size > 0) await Promise.allSettled([...settling]);
}

const EMPTY: Omit<ImageScanSummary, "state"> = {
	image: null,
	scannedAt: null,
	dbUpdatedAt: null,
	counts: null,
	fixable: null,
	stale: false,
	message: null,
};

type Blocker = { state: "unsupported" | "too_old"; message: string };

/** Why a service cannot be scanned at all, before any node is asked. Null when it can. */
function blockerOf(target: NodeFacts | undefined): Blocker | null {
	if (!target) return { state: "unsupported", message: "This service is not placed on a server." };
	if (target.runtime !== "docker") {
		return {
			state: "unsupported",
			message: "Image scans need a Docker server. They are not available on Kubernetes.",
		};
	}
	if (!target.capabilities.includes("imageScan")) {
		return {
			state: "too_old",
			message: "This server's agent is too old to scan images. Update the agent first.",
		};
	}
	return null;
}

/**
 * The image to scan: the reference of an image service, otherwise the image of the latest successful deployment (what
 * a build produced). Null for a service that never deployed, which has nothing on a node to scan yet.
 */
async function scanTargets(
	db: Database,
	rows: readonly ServiceRow[],
): Promise<Map<string, string | null>> {
	const out = new Map<string, string | null>();
	const built: string[] = [];
	for (const r of rows) {
		if (r.spec.source.type === "image") out.set(r.id, r.spec.source.image);
		else built.push(r.id);
	}
	if (built.length === 0) return out;
	const latest = await db
		.selectDistinctOn([deployment.serviceId], {
			serviceId: deployment.serviceId,
			image: deployment.image,
		})
		.from(deployment)
		.where(
			and(
				inArray(deployment.serviceId, built),
				eq(deployment.status, "succeeded"),
				isNotNull(deployment.image),
			),
		)
		.orderBy(deployment.serviceId, desc(deployment.createdAt));
	const byId = new Map(latest.map((d) => [d.serviceId, d.image]));
	for (const id of built) out.set(id, byId.get(id) ?? null);
	return out;
}

function summaryOf(
	image: string | null,
	blocked: Blocker | null,
	stored: ScanRow | undefined,
	now: Date,
): ImageScanSummary {
	if (blocked) return { ...EMPTY, ...blocked };
	if (image === null) {
		return {
			...EMPTY,
			state: "unscanned",
			message: "Deploy the service first. There is no image to scan yet.",
		};
	}
	// A scan of another image (the tag was edited, a new build) says nothing about this one.
	if (!stored || stored.image !== image) return { ...EMPTY, state: "unscanned", image };
	const base = { ...EMPTY, image, stale: stored.stale };
	if (stored.status === "running") {
		if (now.getTime() - stored.startedAt.getTime() > RUNNING_STALE_MS) {
			return {
				...base,
				state: "failed",
				message: "The scan was interrupted before it finished. Scan again.",
			};
		}
		return { ...base, state: "scanning" };
	}
	if (stored.status === "failed") {
		return {
			...base,
			state: "failed",
			scannedAt: stored.finishedAt?.toISOString() ?? null,
			message: stored.message,
		};
	}
	return {
		...base,
		state: stored.status,
		scannedAt: stored.finishedAt?.toISOString() ?? null,
		dbUpdatedAt: stored.dbUpdatedAt?.toISOString() ?? null,
		counts: stored.counts,
		fixable: stored.fixable,
	};
}

/** The stored scans of `ids` and the nodes of `rows`, without the findings unless asked for. */
async function loadScanData(
	db: Database,
	organizationId: string,
	rows: readonly ServiceRow[],
	withFindings: boolean,
) {
	const ids = rows.map((r) => r.id);
	const nodeIds = [...new Set(rows.flatMap((r) => (r.nodeId ? [r.nodeId] : [])))];
	const [scans, nodes, targets] = await Promise.all([
		db
			.select()
			.from(serviceImageScan)
			.where(
				and(
					eq(serviceImageScan.organizationId, organizationId),
					inArray(serviceImageScan.serviceId, ids),
				),
			)
			.then((all) => (withFindings ? all : all.map((s) => ({ ...s, findings: null })))),
		nodeIds.length === 0
			? []
			: db
					.select({ id: node.id, runtime: node.runtime, capabilities: node.capabilities })
					.from(node)
					.where(and(eq(node.organizationId, organizationId), inArray(node.id, nodeIds))),
		scanTargets(db, rows),
	]);
	return {
		scanById: new Map(scans.map((s) => [s.serviceId, s])),
		nodeById: new Map(nodes.map((n) => [n.id, n])),
		targets,
	};
}

/** What the lists show for each of `rows`: look a service up by id. Findings are left out. */
export async function imageScanSummaries(
	db: Database,
	organizationId: string,
	rows: readonly ServiceRow[],
): Promise<(serviceId: string) => ImageScanSummary> {
	const byId = new Map<string, ImageScanSummary>();
	if (rows.length > 0) {
		const { scanById, nodeById, targets } = await loadScanData(db, organizationId, rows, false);
		const now = new Date();
		for (const r of rows) {
			byId.set(
				r.id,
				summaryOf(
					targets.get(r.id) ?? null,
					blockerOf(r.nodeId ? nodeById.get(r.nodeId) : undefined),
					scanById.get(r.id),
					now,
				),
			);
		}
	}
	return (serviceId) => {
		const summary = byId.get(serviceId);
		if (!summary) throw new AppError("INTERNAL", "No scan summary was built for this service.");
		return summary;
	};
}

/** The summary of one service with its findings, for its own page. */
export async function imageScanView(db: Database, svc: ServiceRow): Promise<ImageScanView> {
	const { scanById, nodeById, targets } = await loadScanData(db, svc.organizationId, [svc], true);
	const stored = scanById.get(svc.id);
	const summary = summaryOf(
		targets.get(svc.id) ?? null,
		blockerOf(svc.nodeId ? nodeById.get(svc.nodeId) : undefined),
		stored,
		new Date(),
	);
	const shows = summary.state === "clean" || summary.state === "found";
	const findings: VulnFinding[] = shows ? (stored?.findings ?? []) : [];
	return { ...summary, findings };
}

export type StartedScan = {
	view: ImageScanView;
	/** Resolves when the scan ended, with either outcome. The caller of a manual scan does not wait for it. */
	done: Promise<void>;
};

/**
 * Start a scan of the service's image on its node. The scan runs in the background (it takes minutes) and its outcome
 * is stored; the returned view says `scanning`. A scan that is already running is not started again: its view comes
 * back, so a double click is harmless. A service that cannot be scanned gets the reason as its state.
 */
export async function startImageScan(
	deps: { db: Database },
	svc: ServiceRow,
	now: Date = new Date(),
): Promise<StartedScan> {
	const { db } = deps;
	const nodeId = svc.nodeId ?? svc.spec.nodeId;
	const [targets, nodeRows] = await Promise.all([
		scanTargets(db, [svc]),
		db
			.select({ runtime: node.runtime, capabilities: node.capabilities })
			.from(node)
			.where(and(eq(node.id, nodeId), eq(node.organizationId, svc.organizationId)))
			.limit(1),
	]);
	const image = targets.get(svc.id) ?? null;
	const blocked = blockerOf(nodeRows[0]);
	if (blocked || image === null) {
		return { view: await imageScanView(db, svc), done: Promise.resolve() };
	}

	const set = {
		image,
		status: "running" as const,
		startedAt: now,
		finishedAt: null,
		message: null,
		stale: false,
	};
	const claimed = await db
		.insert(serviceImageScan)
		.values({ serviceId: svc.id, organizationId: svc.organizationId, ...set })
		.onConflictDoUpdate({
			target: serviceImageScan.serviceId,
			set,
			// One scan at a time per service: a fresh running row is left alone.
			setWhere: or(
				ne(serviceImageScan.status, "running"),
				lt(serviceImageScan.startedAt, new Date(now.getTime() - RUNNING_STALE_MS)),
			),
		})
		.returning({ serviceId: serviceImageScan.serviceId });
	const view = await imageScanView(db, svc);
	if (claimed.length === 0) return { view, done: Promise.resolve() };

	const done = runScan(db, svc, image, nodeId, now).catch((err: unknown) =>
		log.error({ err, serviceId: svc.id }, "image scan bookkeeping failed"),
	);
	settling.add(done);
	void done.finally(() => settling.delete(done));
	return { view, done };
}

/** Ask the node, then store the outcome of the scan this claim started (and no newer one). */
async function runScan(
	db: Database,
	svc: ServiceRow,
	image: string,
	nodeId: string,
	startedAt: Date,
): Promise<void> {
	const own = and(
		eq(serviceImageScan.serviceId, svc.id),
		eq(serviceImageScan.startedAt, startedAt),
	);
	const fail = (message: string) =>
		db
			.update(serviceImageScan)
			.set({ status: "failed", message, finishedAt: new Date() })
			.where(own);
	const hub = getAgentHub();
	if (!hub.isOnline(nodeId)) {
		await fail("The server is offline, so the image could not be scanned.");
		return;
	}
	try {
		const ref = workloadRef(await loadServiceContext(db, svc.id));
		const raw = await hub.call(
			nodeId,
			{ kind: "image.vulnScan", image, ref },
			{ timeoutMs: CALL_TIMEOUT_MS },
		);
		const parsed = VulnScanResultSchema.safeParse(raw);
		if (!parsed.success) {
			await fail("The server sent an answer that could not be read.");
			return;
		}
		const r = parsed.data;
		await db
			.update(serviceImageScan)
			.set({
				status: sumCounts(r.counts) > 0 ? "found" : "clean",
				counts: r.counts,
				fixable: r.fixable,
				findings: r.findings,
				dbUpdatedAt: r.dbUpdatedAt ? new Date(r.dbUpdatedAt) : null,
				message: null,
				finishedAt: new Date(),
			})
			.where(own);
	} catch (err) {
		if (err instanceof AppError) {
			await fail(scrubString(err.message));
			return;
		}
		log.error({ err, serviceId: svc.id }, "image scan crashed");
		await fail("The scan failed. See the server logs.");
	}
}

/**
 * A deployment ended with the service serving: whatever the last scan looked at may not be what runs now. The result
 * stays visible, marked out of date; nothing is scanned automatically.
 */
export async function markScanStale(db: Database, serviceId: string): Promise<void> {
	await db
		.update(serviceImageScan)
		.set({ stale: true })
		.where(eq(serviceImageScan.serviceId, serviceId));
}
