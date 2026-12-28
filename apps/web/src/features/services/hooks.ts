import { useEffect, useState } from "react";

export function useDebouncedValue<T>(value: T, ms: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const t = window.setTimeout(() => setDebounced(value), ms);
		return () => window.clearTimeout(t);
	}, [value, ms]);
	return debounced;
}

interface PagedQuery {
	hasNextPage: boolean;
	isFetchingNextPage: boolean;
	fetchNextPage: () => unknown;
}

/**
 * For pickers and small reference lists that need every row: keeps requesting pages (200 at a
 * time) until the cursor runs out. Large browsable lists use a visible "Load more" instead.
 */
export function useDrainPages(query: PagedQuery): void {
	const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
	useEffect(() => {
		if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
	}, [hasNextPage, isFetchingNextPage, fetchNextPage]);
}
