import { Plus, Stack } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { newComposePath, stackPath } from "./compose-model";

/** The compose stacks of one environment, with a way to start a new one. */
export function StacksPanel({
	projectId,
	environmentId,
}: {
	projectId: string;
	environmentId: string;
}) {
	const trpc = useTRPC();
	const can = useCan();
	const query = useQuery(trpc.compose.list.queryOptions({ environmentId, limit: 100 }));
	const canCreate = can("service:create");

	if (query.isPending) return <Skeleton className="h-24 w-full" />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load the stacks"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isRefetching}
			/>
		);
	}
	const items = query.data.items;
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Stack}
				title="No compose stacks"
				description="Paste a docker-compose file or point at a git repository. Every service in it is created, wired together and deployed in dependency order."
				actions={
					canCreate ? (
						<Button
							asChild
							variant="primary"
							leadingIcon={<Plus className="size-4" weight="bold" />}
						>
							<Link to={newComposePath(projectId, environmentId)}>New compose stack</Link>
						</Button>
					) : undefined
				}
			/>
		);
	}
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Stack</TableHead>
					<TableHead>Source</TableHead>
					<TableHead numeric>Services</TableHead>
					<TableHead>Updated</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((s) => (
					<TableRow key={s.id}>
						<TableCell>
							<Link
								to={stackPath(projectId, s.id)}
								className="font-medium text-fg hover:text-accent focus-ring rounded-sm"
							>
								{s.name}
							</Link>
							<span className="num ml-2 text-xs text-faint">{s.slug}</span>
						</TableCell>
						<TableCell>
							<Badge tone={s.sourceKind === "git" ? "info" : "neutral"} size="sm">
								{s.sourceKind === "git" ? "git" : "pasted"}
							</Badge>
						</TableCell>
						<TableCell numeric>{s.serviceCount}</TableCell>
						<TableCell className="text-muted">{relativeTime(s.updatedAt)}</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}
