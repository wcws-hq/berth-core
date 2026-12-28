import { Compass } from "@phosphor-icons/react";
import { Link } from "react-router";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";

export function NotFoundState() {
	return (
		<div className="grid min-h-[100dvh] place-items-center bg-bg p-6">
			<EmptyState
				variant="inline"
				icon={Compass}
				title="Page not found"
				description="This address does not match anything in the control plane. It may have moved, or the link is mistyped."
				actions={
					<Button asChild variant="outline">
						<Link to="/">Back to dashboard</Link>
					</Button>
				}
			/>
		</div>
	);
}
