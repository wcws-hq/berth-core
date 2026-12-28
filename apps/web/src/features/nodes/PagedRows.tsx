import { type ReactNode, useState } from "react";
import { LoadMore } from "@/features/org/LoadMore";

const PAGE = 100;

/** Rows shown a page at a time so a node with a thousand containers stays quick. */
export function PagedRows<T>({
	rows,
	empty,
	children,
}: {
	rows: readonly T[];
	empty: ReactNode;
	children: (visible: readonly T[]) => ReactNode;
}) {
	const [shown, setShown] = useState(PAGE);
	if (rows.length === 0) return <>{empty}</>;
	const visible = rows.slice(0, shown);
	return (
		<>
			{children(visible)}
			<LoadMore
				shown={visible.length}
				hasNextPage={visible.length < rows.length}
				loading={false}
				onLoadMore={() => setShown((n) => n + PAGE)}
			/>
		</>
	);
}
