import { Button } from "@/ui/button";

/** Footer for cursor-paginated lists. Renders nothing when there is no further page. */
export function LoadMore({
	hasNextPage,
	loading,
	onLoadMore,
	shown,
}: {
	hasNextPage: boolean;
	loading: boolean;
	onLoadMore: () => void;
	shown: number;
}) {
	if (shown === 0 && !hasNextPage) return null;
	return (
		<div className="flex items-center justify-between gap-3 pt-3 text-xs text-faint">
			<span className="num">{shown} shown</span>
			{hasNextPage ? (
				<Button
					variant="outline"
					size="sm"
					loading={loading}
					loadingLabel="Loading"
					onClick={onLoadMore}
				>
					Load more
				</Button>
			) : null}
		</div>
	);
}
