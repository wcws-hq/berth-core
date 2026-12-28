export interface ProjectLike {
	id: string;
	name: string;
	slug: string;
	description: string;
	updatedAt: string;
}

export interface ServiceLike {
	projectId: string;
	environmentId: string;
	updatedAt: string;
}

export interface ProjectStats {
	services: number;
	/** Most recent change to the project or any of its services (ISO). */
	lastActivity: string;
}

/**
 * The project list carries environment counts but not service counts, so the page counts the
 * services it loaded (`service.list`). `complete` says whether every page was read; when it is
 * false the counts are lower bounds and the UI shows them with a plus sign.
 */
export function projectStats(
	projects: readonly ProjectLike[],
	services: readonly ServiceLike[],
): Map<string, ProjectStats> {
	const stats = new Map<string, ProjectStats>(
		projects.map((p) => [p.id, { services: 0, lastActivity: p.updatedAt }]),
	);
	for (const s of services) {
		const cur = stats.get(s.projectId);
		if (!cur) continue;
		stats.set(s.projectId, {
			services: cur.services + 1,
			lastActivity:
				Date.parse(s.updatedAt) > Date.parse(cur.lastActivity) ? s.updatedAt : cur.lastActivity,
		});
	}
	return stats;
}

export function filterProjects<T extends ProjectLike>(projects: readonly T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	if (q === "") return [...projects];
	return projects.filter((p) =>
		[p.name, p.slug, p.description].some((field) => field.toLowerCase().includes(q)),
	);
}

/** Most recently active first, then name: the tile at the top is the one you were last working in. */
export function sortByActivity<T extends ProjectLike>(
	projects: readonly T[],
	stats: ReadonlyMap<string, ProjectStats>,
): T[] {
	const at = (p: T) => Date.parse(stats.get(p.id)?.lastActivity ?? p.updatedAt);
	return [...projects].sort((a, b) => at(b) - at(a) || a.name.localeCompare(b.name));
}
