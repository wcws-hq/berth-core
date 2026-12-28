export interface TextMatch {
	score: number;
	/** Character positions in the original text that matched, for highlighting. */
	indices: number[];
}

export interface Ranked<T> {
	item: T;
	score: number;
	/** Highlight positions within the primary (first) text. */
	indices: number[];
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

function matchToken(token: string, text: string): TextMatch | null {
	const at = text.indexOf(token);
	if (at >= 0) {
		const boundary = at === 0 || !isWordChar(text[at - 1]);
		const score =
			200 +
			(at === 0 ? 80 : 0) +
			(boundary ? 40 : 0) -
			Math.min(at, 60) +
			(token.length / text.length) * 20;
		return { score, indices: Array.from({ length: token.length }, (_, i) => at + i) };
	}
	// subsequence fallback ("dpl" matches "deployments"), always scores below any substring hit
	const indices: number[] = [];
	let from = 0;
	let streak = 0;
	let score = 60;
	for (const ch of token) {
		const found = text.indexOf(ch, from);
		if (found < 0) return null;
		if (indices.length > 0 && found === (indices[indices.length - 1] ?? -2) + 1) {
			streak += 1;
			score += 6 * streak;
		} else {
			streak = 0;
			score -= Math.min(found - from, 8);
		}
		if (found === 0 || !isWordChar(text[found - 1])) score += 8;
		indices.push(found);
		from = found + 1;
	}
	// scattered letters ("dep" across "Databases and Backups") are noise, not a match
	const span = (indices[indices.length - 1] ?? 0) - (indices[0] ?? 0) + 1;
	if (span > token.length * 3) return null;
	return { score: Math.min(score, 150), indices };
}

/**
 * Case-insensitive match where every whitespace-separated token of `query` must hit.
 * Returns null when any token is missing. An empty query matches everything with score 0.
 */
export function matchText(query: string, text: string): TextMatch | null {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { score: 0, indices: [] };
	const haystack = text.toLowerCase();
	let score = 0;
	const indices = new Set<number>();
	for (const token of tokens) {
		const m = matchToken(token, haystack);
		if (!m) return null;
		score += m.score;
		for (const i of m.indices) indices.add(i);
	}
	return { score, indices: [...indices].sort((a, b) => a - b) };
}

/**
 * Ranks `items` against `query`. `getTexts` returns the primary text first, then optional
 * keyword texts (weighted lower, never highlighted). Ties keep the original order.
 */
export function rankItems<T>(
	items: readonly T[],
	query: string,
	getTexts: (item: T) => readonly string[],
): Ranked<T>[] {
	if (!query.trim()) return items.map((item) => ({ item, score: 0, indices: [] }));
	const out: (Ranked<T> & { order: number })[] = [];
	items.forEach((item, order) => {
		const [primary = "", ...keywords] = getTexts(item);
		const main = matchText(query, primary);
		if (main) {
			out.push({ item, score: main.score + 100, indices: main.indices, order });
			return;
		}
		let best: number | null = null;
		for (const kw of keywords) {
			const m = matchText(query, kw);
			if (m && (best === null || m.score > best)) best = m.score;
		}
		if (best !== null) out.push({ item, score: best, indices: [], order });
	});
	out.sort((a, b) => b.score - a.score || a.order - b.order);
	return out.map(({ item, score, indices }) => ({ item, score, indices }));
}
