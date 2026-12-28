import {
	certificate,
	type Database,
	type DeliveryMessage,
	deployment,
	environment,
	node,
	project,
	schedule,
	service,
	uptimeCheck,
} from "@wcws/db";
import { scrubString } from "@wcws/logger";
import { eq } from "drizzle-orm";
import type { NotifiableEvent } from "../../events";

const MAX_ERROR_CHARS = 300;
const MIN = 60_000;

/** Same event inside this window on the same channel is dropped (flapping nodes, repeated unhealthy reports). */
const DEDUPE_WINDOW_MS: Partial<Record<NotifiableEvent["kind"], number>> = {
	"node.offline": 5 * MIN,
	"node.online": 5 * MIN,
	"node.resource_threshold": 30 * MIN,
	"service.unhealthy": 10 * MIN,
	"uptime.down": 5 * MIN,
	"uptime.up": 5 * MIN,
	"uptime.degraded": 15 * MIN,
	"autoscale.scaled": 5 * MIN,
	"autoscale.slept": 2 * MIN,
	"autoscale.woke": 2 * MIN,
	"uptime.cert_expiring": 12 * 60 * MIN,
};

export type EventContext = {
	message: DeliveryMessage;
	/** Which service the event is about; scope rules match against it. Node events carry none. */
	projectId: string | null;
	serviceId: string | null;
	dedupeKey: string | null;
	dedupeWindowMs: number;
};

/** One line, credential shapes removed, short enough for a chat message. */
function summarizeError(error: string | null | undefined): string | null {
	if (!error) return null;
	const flat = scrubString(error).replace(/\s+/g, " ").trim();
	if (flat === "") return null;
	return flat.length > MAX_ERROR_CHARS ? `${flat.slice(0, MAX_ERROR_CHARS - 1)}…` : flat;
}

function formatBytes(bytes: number): string {
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function formatDuration(seconds: number): string {
	if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return `${hours} h ${minutes % 60} min`;
}

type ServiceInfo = {
	serviceName: string;
	kind: string;
	environmentName: string;
	projectId: string;
	projectName: string;
};

async function loadService(db: Database, serviceId: string): Promise<ServiceInfo | null> {
	const row = (
		await db
			.select({
				serviceName: service.name,
				kind: service.kind,
				environmentName: environment.name,
				projectId: project.id,
				projectName: project.name,
			})
			.from(service)
			.innerJoin(environment, eq(environment.id, service.environmentId))
			.innerJoin(project, eq(project.id, environment.projectId))
			.where(eq(service.id, serviceId))
			.limit(1)
	)[0];
	return row ?? null;
}

const titled = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

type Fact = [label: string, value: string];

function assemble(opts: {
	title: string;
	facts: Fact[];
	link: string | null;
	baseUrl: string;
}): DeliveryMessage {
	const facts = opts.facts.filter(([, v]) => v !== "");
	const fields = Object.fromEntries(
		facts.map(([k, v]) => [k.toLowerCase().replace(/\s+/g, "_"), v]),
	);
	const lines = facts.map(([k, v]) => `${k}: ${v}`);
	return {
		title: opts.title,
		text: lines.join("\n"),
		link: opts.link ? `${opts.baseUrl}${opts.link}` : null,
		fields,
	};
}

function serviceFacts(svc: ServiceInfo): Fact[] {
	return [
		[svc.kind === "database" ? "Database" : "Service", svc.serviceName],
		["Project", svc.projectName],
		["Environment", svc.environmentName],
	];
}

/**
 * Turn an event into a plain message with the facts a person needs: what, where, status, a short error and a
 * link to the page in the UI. Returns null when the service or node it is about no longer exists.
 * Nothing secret is read: only names, ids and the scrubbed error summary.
 */
export async function buildEventContext(
	db: Database,
	baseUrl: string,
	event: NotifiableEvent,
): Promise<EventContext | null> {
	const base = baseUrl.replace(/\/+$/, "");
	const windowMs = DEDUPE_WINDOW_MS[event.kind] ?? 0;
	const make = (
		subject: { projectId: string | null; serviceId: string | null },
		msg: DeliveryMessage,
		dedupeKey: string | null,
	): EventContext => ({
		message: msg,
		projectId: subject.projectId,
		serviceId: subject.serviceId,
		dedupeKey: windowMs > 0 ? dedupeKey : null,
		dedupeWindowMs: windowMs,
	});

	switch (event.kind) {
		case "deployment.succeeded":
		case "deployment.failed":
		case "deployment.rolled_back": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			const dep = (
				await db.select().from(deployment).where(eq(deployment.id, event.deploymentId)).limit(1)
			)[0];
			const status = event.kind.slice("deployment.".length).replace("_", " ");
			const facts: Fact[] = [
				...serviceFacts(svc),
				["Status", status],
				["Trigger", dep?.trigger ?? ""],
				["Commit", dep?.commitSha ? dep.commitSha.slice(0, 8) : ""],
				["Error", summarizeError(event.error) ?? ""],
			];
			return make(
				{ projectId: svc.projectId, serviceId: event.serviceId },
				assemble({
					title: `Deployment ${status}: ${svc.serviceName}`,
					facts,
					link: `/deployments/${event.deploymentId}`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "backup.succeeded":
		case "backup.failed":
		case "restore.succeeded":
		case "restore.failed": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			const [what, outcome] = event.kind.split(".") as [string, string];
			return make(
				{ projectId: svc.projectId, serviceId: event.serviceId },
				assemble({
					title: `${titled(what)} ${outcome}: ${svc.serviceName}${event.volume ? ` (volume ${event.volume})` : ""}`,
					facts: [
						...serviceFacts(svc),
						["Volume", event.volume ?? ""],
						["Status", outcome],
						["Error", summarizeError(event.error) ?? ""],
					],
					link: event.volume
						? `/projects/${svc.projectId}/services/${event.serviceId}?tab=backups`
						: `/databases/${event.serviceId}`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "cleanup.completed":
		case "cleanup.failed": {
			const row = await loadNode(db, event.nodeId);
			if (!row) return null;
			const failed = event.kind === "cleanup.failed";
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: failed ? `Cleanup failed on ${row.name}` : `Cleanup finished on ${row.name}`,
					facts: [
						["Node", row.name],
						["Status", failed ? "failed" : "completed"],
						["Reclaimed", event.reclaimedBytes === null ? "" : formatBytes(event.reclaimedBytes)],
						["Error", summarizeError(event.error) ?? ""],
					],
					link: `/nodes/${event.nodeId}?tab=cleanup`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "node.offline":
		case "node.online": {
			const row = await loadNode(db, event.nodeId);
			if (!row) return null;
			const online = event.kind === "node.online";
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: online ? `Node back online: ${row.name}` : `Node offline: ${row.name}`,
					facts: [
						["Node", row.name],
						["Runtime", row.runtime],
						["Status", online ? "online" : "offline"],
					],
					link: `/nodes/${event.nodeId}`,
					baseUrl: base,
				}),
				`${event.kind}:${event.nodeId}`,
			);
		}
		case "node.resource_threshold": {
			const row = await loadNode(db, event.nodeId);
			if (!row) return null;
			const label = { cpu: "CPU", memory: "Memory", disk: "Disk" }[event.metric];
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: `High ${label.toLowerCase()} usage on ${row.name}`,
					facts: [
						["Node", row.name],
						["Metric", label],
						["Usage", `${Math.round(event.percent)}% (limit ${event.limit}%)`],
						["Duration", `over the limit for at least ${event.minutes} minutes`],
					],
					link: `/nodes/${event.nodeId}`,
					baseUrl: base,
				}),
				`${event.kind}:${event.ruleId}:${event.nodeId}:${event.metric}`,
			);
		}
		case "service.unhealthy": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			return make(
				{ projectId: svc.projectId, serviceId: event.serviceId },
				assemble({
					title: `Service unhealthy: ${svc.serviceName}`,
					facts: [
						...serviceFacts(svc),
						["Status", "failed"],
						["Message", summarizeError(event.message) ?? ""],
					],
					link: `/projects/${svc.projectId}/services/${event.serviceId}`,
					baseUrl: base,
				}),
				`${event.kind}:${event.serviceId}`,
			);
		}
		case "schedule.failed": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			const sch = (
				await db
					.select({ name: schedule.name })
					.from(schedule)
					.where(eq(schedule.id, event.scheduleId))
					.limit(1)
			)[0];
			return make(
				{ projectId: svc.projectId, serviceId: event.serviceId },
				assemble({
					title: `Schedule failed: ${sch?.name ?? "unknown"} on ${svc.serviceName}`,
					facts: [
						["Schedule", sch?.name ?? ""],
						...serviceFacts(svc),
						["Status", "failed"],
						["Error", summarizeError(event.error) ?? ""],
					],
					link: `/projects/${svc.projectId}/services/${event.serviceId}?tab=schedules`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "certificate.expiring": {
			const cert = (
				await db
					.select({
						name: certificate.name,
						commonName: certificate.commonName,
						notAfter: certificate.notAfter,
					})
					.from(certificate)
					.where(eq(certificate.id, event.certificateId))
					.limit(1)
			)[0];
			if (!cert) return null;
			const expired = event.daysLeft < 0 || cert.notAfter.getTime() <= Date.parse(event.at);
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: expired
						? `Certificate expired: ${cert.name}`
						: `Certificate expires in ${Math.max(event.daysLeft, 0)} day${event.daysLeft === 1 ? "" : "s"}: ${cert.name}`,
					facts: [
						["Certificate", cert.name],
						["Common name", cert.commonName ?? ""],
						["Expires", cert.notAfter.toISOString()],
						["Status", expired ? "expired" : "expiring"],
					],
					link: "/settings/certificates",
					baseUrl: base,
				}),
				null,
			);
		}
		case "uptime.down":
		case "uptime.degraded":
		case "uptime.up":
		case "uptime.cert_expiring": {
			const check = (
				await db
					.select({ name: uptimeCheck.name, type: uptimeCheck.type, config: uptimeCheck.config })
					.from(uptimeCheck)
					.where(eq(uptimeCheck.id, event.checkId))
					.limit(1)
			)[0];
			if (!check) return null;
			const svc = event.serviceId ? await loadService(db, event.serviceId) : null;
			const target =
				check.config.type === "http"
					? check.config.url
					: `${check.config.host}:${check.config.port}`;
			const facts: Fact[] = [
				["Check", check.name],
				["Target", target],
				...(svc ? serviceFacts(svc) : []),
			];
			const subject = {
				projectId: svc?.projectId ?? null,
				serviceId: svc ? event.serviceId : null,
			};
			const link = "/uptime";
			if (event.kind === "uptime.up") {
				return make(
					subject,
					assemble({
						title: `Back up: ${check.name}`,
						facts: [...facts, ["Status", "up"], ["Down for", formatDuration(event.downSec)]],
						link,
						baseUrl: base,
					}),
					`${event.kind}:${event.checkId}`,
				);
			}
			if (event.kind === "uptime.cert_expiring") {
				const expired = event.level === "expired";
				return make(
					subject,
					assemble({
						title: expired
							? `Certificate expired: ${check.name}`
							: `Certificate expires in ${Math.max(event.daysLeft, 0)} day${event.daysLeft === 1 ? "" : "s"}: ${check.name}`,
						facts: [...facts, ["Status", event.level]],
						link,
						baseUrl: base,
					}),
					`${event.kind}:${event.checkId}:${event.level}`,
				);
			}
			const down = event.kind === "uptime.down";
			return make(
				subject,
				assemble({
					title: down ? `Down: ${check.name}` : `Slow: ${check.name}`,
					facts: [
						...facts,
						["Status", down ? "down" : "degraded"],
						["Reason", summarizeError(event.detail) ?? ""],
					],
					link,
					baseUrl: base,
				}),
				`${event.kind}:${event.checkId}`,
			);
		}
		case "update.available":
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: `${event.critical ? "Required update" : "Update available"}: Berth ${event.version}`,
					facts: [
						["Installed", event.currentVersion],
						["Available", event.version],
						["Channel", event.channel],
						["Priority", event.critical ? "critical" : "normal"],
					],
					link: "/settings/updates",
					baseUrl: base,
				}),
				null,
			);
		case "update.agent_failed": {
			const row = await loadNode(db, event.nodeId);
			if (!row) return null;
			return make(
				{ projectId: null, serviceId: null },
				assemble({
					title: `Agent update failed on ${row.name}`,
					facts: [
						["Node", row.name],
						["Agent", event.agentVersion ?? ""],
						["Update to", event.version],
						["Reason", summarizeError(event.reason) ?? ""],
					],
					link: `/nodes/${event.nodeId}`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "canary.step":
		case "canary.promoted":
		case "canary.aborted": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			const title = {
				"canary.step": `Canary at ${event.weight}%: ${svc.serviceName}`,
				"canary.promoted": `Canary promoted: ${svc.serviceName}`,
				"canary.aborted": `Canary rolled back: ${svc.serviceName}`,
			}[event.kind];
			return make(
				{ projectId: svc.projectId, serviceId: event.serviceId },
				assemble({
					title,
					facts: [
						...serviceFacts(svc),
						[
							"Traffic",
							event.kind === "canary.aborted" ? "stable revision" : `${event.weight}% canary`,
						],
						["Detail", summarizeError(event.detail) ?? ""],
					],
					link: `/deployments/${event.deploymentId}`,
					baseUrl: base,
				}),
				null,
			);
		}
		case "autoscale.scaled":
		case "autoscale.slept":
		case "autoscale.woke": {
			const svc = await loadService(db, event.serviceId);
			if (!svc) return null;
			const link = `/projects/${svc.projectId}/services/${event.serviceId}?tab=metrics`;
			const subject = { projectId: svc.projectId, serviceId: event.serviceId };
			const detail: Fact = ["Detail", summarizeError(event.detail) ?? ""];
			const how: Fact = ["Caused by", event.trigger];
			if (event.kind === "autoscale.scaled") {
				return make(
					subject,
					assemble({
						title: `Scaled ${event.toReplicas > event.fromReplicas ? "up" : "down"} to ${event.toReplicas}: ${svc.serviceName}`,
						facts: [
							...serviceFacts(svc),
							["Replicas", `${event.fromReplicas} to ${event.toReplicas}`],
							how,
							detail,
						],
						link,
						baseUrl: base,
					}),
					`${event.kind}:${event.serviceId}`,
				);
			}
			const status =
				event.kind === "autoscale.slept" ? "asleep" : `awake with ${event.replicas} replica(s)`;
			return make(
				subject,
				assemble({
					title: `${event.kind === "autoscale.slept" ? "Asleep" : "Awake"}: ${svc.serviceName}`,
					facts: [...serviceFacts(svc), ["Status", status], how, detail],
					link,
					baseUrl: base,
				}),
				`${event.kind}:${event.serviceId}`,
			);
		}
	}
}

async function loadNode(db: Database, nodeId: string) {
	return (
		(
			await db
				.select({ name: node.name, runtime: node.runtime })
				.from(node)
				.where(eq(node.id, nodeId))
				.limit(1)
		)[0] ?? null
	);
}
