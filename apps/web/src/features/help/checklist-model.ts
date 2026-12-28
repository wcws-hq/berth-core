import type { GuidePath } from "./help-links";

type ChecklistId = "server" | "project" | "service" | "domain" | "backup" | "notifications";

/**
 * What the console knows about the organization. A field that is `undefined` could not be read
 * (the caller lacks the permission, or the data has not arrived), and its step is left out
 * instead of being shown as undone.
 */
export interface ChecklistFacts {
	/** Servers and clusters that are connected right now. */
	serversOnline?: number;
	/** Servers and clusters that were ever added. */
	serversTotal?: number;
	projects?: number;
	/** The newest project, where "add a service" starts. */
	firstProjectId?: string | null;
	services?: number;
	servicesRunning?: number;
	/** Services with at least one domain. */
	servicesWithDomain?: number;
	/** The first service that has no domain yet, so the step can open its Domains tab. */
	domainTarget?: { projectId: string; serviceId: string } | null;
	backupDestinations?: number;
	notificationChannels?: number;
}

export interface ChecklistItem {
	id: ChecklistId;
	title: string;
	/** One sentence: what to do while undone, what is true once done. */
	hint: string;
	done: boolean;
	/** The console screen where the step is done. */
	to: string;
	/** The guide that explains the step. */
	guide: GuidePath;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function serverItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.serversOnline === undefined) return null;
	const done = f.serversOnline > 0;
	const added = f.serversTotal ?? 0;
	return {
		id: "server",
		title: "Connect a server",
		hint: done
			? `${plural(f.serversOnline, "server")} connected.`
			: added > 0
				? "A server is added but not online yet. Check that the agent is running."
				: "Add the machine your apps will run on.",
		done,
		to: "/nodes",
		guide: "getting-started/connect-your-first-server",
	};
}

function projectItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.projects === undefined) return null;
	const done = f.projects > 0;
	return {
		id: "project",
		title: "Create a project",
		hint: done
			? `${plural(f.projects, "project")} created.`
			: "A project holds the apps of one product.",
		done,
		to: "/projects",
		guide: "getting-started/concepts",
	};
}

function serviceItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.servicesRunning === undefined) return null;
	const done = f.servicesRunning > 0;
	const created = f.services ?? 0;
	return {
		id: "service",
		title: "Deploy your first app",
		hint: done
			? `${plural(f.servicesRunning, "service")} running.`
			: created > 0
				? "A service exists but is not running yet. Deploy it and watch the log."
				: "Create a service from an image, a Git repository or a zip file.",
		done,
		to: f.firstProjectId ? `/projects/${f.firstProjectId}/services/new` : "/projects",
		guide: "getting-started/deploy-your-first-app",
	};
}

function domainItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.servicesWithDomain === undefined) return null;
	const done = f.servicesWithDomain > 0;
	const target = f.domainTarget;
	return {
		id: "domain",
		title: "Add a domain",
		hint: done
			? `${plural(f.servicesWithDomain, "service")} reachable on its own address.`
			: "Give an app an address such as app.example.com with HTTPS.",
		done,
		to: target
			? `/projects/${target.projectId}/services/${target.serviceId}?tab=domains`
			: "/projects",
		guide: "getting-started/add-a-domain",
	};
}

function backupItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.backupDestinations === undefined) return null;
	const done = f.backupDestinations > 0;
	return {
		id: "backup",
		title: "Choose where backups go",
		hint: done
			? "A backup destination is ready."
			: "Add a folder or S3 storage so database and volume backups have a home.",
		done,
		to: "/backups",
		guide: "operate/backup-destinations",
	};
}

function notificationItem(f: ChecklistFacts): ChecklistItem | null {
	if (f.notificationChannels === undefined) return null;
	const done = f.notificationChannels > 0;
	return {
		id: "notifications",
		title: "Set up notifications",
		hint: done
			? "A channel is ready to send alerts."
			: "Get a message when a deploy fails or a server goes quiet.",
		done,
		to: "/settings/notifications",
		guide: "operate/notifications",
	};
}

/** The getting started steps the reader can see, in the order to do them. */
export function buildChecklist(facts: ChecklistFacts): ChecklistItem[] {
	return [
		serverItem(facts),
		projectItem(facts),
		serviceItem(facts),
		domainItem(facts),
		backupItem(facts),
		notificationItem(facts),
	].filter((item): item is ChecklistItem => item !== null);
}

export interface ChecklistProgress {
	done: number;
	total: number;
	complete: boolean;
}

export function checklistProgress(items: readonly ChecklistItem[]): ChecklistProgress {
	const done = items.filter((i) => i.done).length;
	return { done, total: items.length, complete: items.length > 0 && done === items.length };
}

/** The first step still to do, which the checklist highlights as "next". */
export const nextStep = (items: readonly ChecklistItem[]): ChecklistItem | undefined =>
	items.find((i) => !i.done);

const KEY_PREFIX = "wcws.help.checklist.dismissed";

/** Where one user's dismissal is kept: per user, so a shared browser does not hide it for others. */
export const dismissalKey = (userId: string | undefined): string =>
	`${KEY_PREFIX}.${userId ?? "anonymous"}`;

export function readDismissed(storage: Pick<Storage, "getItem">, userId: string | undefined) {
	try {
		return storage.getItem(dismissalKey(userId)) === "1";
	} catch {
		return false;
	}
}

export function writeDismissed(
	storage: Pick<Storage, "setItem" | "removeItem">,
	userId: string | undefined,
	dismissed: boolean,
) {
	try {
		if (dismissed) storage.setItem(dismissalKey(userId), "1");
		else storage.removeItem(dismissalKey(userId));
	} catch {
		// storage can be disabled (private mode); the checklist then simply reappears next visit
	}
}
