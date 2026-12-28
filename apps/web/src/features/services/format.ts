const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const dateFormat = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "short",
	year: "numeric",
});
const dateTimeFormat = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
});

/** "just now", "12m ago", "3h ago", "5d ago", then a calendar date. Future timestamps read "just now". */
export function relativeTime(iso: string, now: number = Date.now()): string {
	const then = Date.parse(iso);
	if (Number.isNaN(then)) return "unknown";
	const age = now - then;
	if (age < MINUTE) return "just now";
	if (age < HOUR) return `${Math.floor(age / MINUTE)}m ago`;
	if (age < DAY) return `${Math.floor(age / HOUR)}h ago`;
	if (age < 30 * DAY) return `${Math.floor(age / DAY)}d ago`;
	return dateFormat.format(then);
}

export function absoluteTime(iso: string): string {
	const then = Date.parse(iso);
	return Number.isNaN(then) ? "unknown" : dateTimeFormat.format(then);
}

/** Lowercase, dashes between words, at most 48 characters: a safe default for project and environment slugs. */
export function slugify(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");
}

export type SourceSummary =
	| { type: "image"; image: string }
	| { type: "git"; repoUrl: string; ref: string }
	| { type: "upload"; uploadId: string };

/** `nginx:1.27`, `github.com/org/repo@main` or `Uploaded archive`, for table cells. */
export function sourceLabel(source: SourceSummary): string {
	if (source.type === "image") return source.image;
	if (source.type === "upload") return "Uploaded archive";
	return `${source.repoUrl.replace(/^https:\/\//, "").replace(/\.git$/, "")}@${source.ref}`;
}
