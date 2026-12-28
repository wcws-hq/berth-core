import type { ReactNode } from "react";
import { rankItems } from "@/lib/search";

export interface Command {
	id: string;
	label: string;
	group: string;
	icon?: ReactNode;
	keywords?: readonly string[];
	shortcut?: string;
	hint?: string;
	perform: () => void;
}

export interface CommandHit {
	command: Command;
	/** Positions in `command.label` to highlight. */
	indices: readonly number[];
}

export interface CommandGroup {
	group: string;
	hits: CommandHit[];
}

/**
 * Filters and ranks commands, then groups them. Groups keep the order in which they first
 * appear in `commands` (so Navigation stays above Actions) and hits are ordered by score.
 */
export function filterCommands(commands: readonly Command[], query: string): CommandGroup[] {
	const ranked = rankItems(commands, query, (c) => [c.label, c.group, ...(c.keywords ?? [])]);
	const order: string[] = [];
	for (const c of commands) if (!order.includes(c.group)) order.push(c.group);
	const byGroup = new Map<string, CommandHit[]>();
	for (const { item, indices } of ranked) {
		const list = byGroup.get(item.group) ?? [];
		list.push({ command: item, indices });
		byGroup.set(item.group, list);
	}
	return order.flatMap((group) => {
		const hits = byGroup.get(group);
		return hits ? [{ group, hits }] : [];
	});
}

export const flattenHits = (groups: readonly CommandGroup[]): CommandHit[] =>
	groups.flatMap((g) => g.hits);
