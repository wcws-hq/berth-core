import { LockKey } from "@phosphor-icons/react";
import type { Permission } from "@wcws/shared";
import type { ReactNode } from "react";
import { EmptyState } from "@/ui/empty-state";
import { Skeleton } from "@/ui/skeleton";
import { useCan } from "./use-me";

/**
 * Shows an explanation instead of a page the caller cannot use. The API enforces the same rule;
 * this only avoids rendering a screen that would be all errors.
 */
export function RequirePermission({
	permission,
	children,
}: {
	permission: Permission;
	children: ReactNode;
}) {
	const can = useCan();
	if (!can.loaded) return <Skeleton className="h-40 w-full" />;
	if (!can(permission)) {
		return (
			<EmptyState
				variant="inline"
				icon={LockKey}
				title="You do not have access to this"
				description={
					<>
						This page needs the <span className="num text-fg">{permission}</span> permission. Ask an
						organization admin to grant it to your role.
					</>
				}
			/>
		);
	}
	return children;
}
