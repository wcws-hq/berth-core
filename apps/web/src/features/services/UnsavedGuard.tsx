import { type RefObject, useEffect } from "react";
import { useBlocker } from "react-router";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogFooter } from "@/ui/dialog";

export interface UnsavedGuardProps {
	/** True while there are edits that would be lost. */
	when: boolean;
	/** Set to true right before a deliberate navigation (after a save or a delete) to let it through. */
	bypass: RefObject<boolean>;
	description: string;
}

/** Blocks in-app navigation and tab close while `when` holds, asking before edits are discarded. */
export function UnsavedGuard({ when, bypass, description }: UnsavedGuardProps) {
	const blocker = useBlocker(
		({ currentLocation, nextLocation }) =>
			when && !bypass.current && currentLocation.pathname !== nextLocation.pathname,
	);
	useEffect(() => {
		if (!when) return;
		const warn = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [when]);

	const blocked = blocker.state === "blocked";
	return (
		<Dialog
			open={blocked}
			onOpenChange={(open) => {
				if (!open && blocker.state === "blocked") blocker.reset();
			}}
		>
			<DialogContent size="sm" title="Discard unsaved changes?" description={description}>
				<DialogFooter>
					<Button variant="ghost" onClick={() => blocker.state === "blocked" && blocker.reset()}>
						Keep editing
					</Button>
					<Button variant="danger" onClick={() => blocker.state === "blocked" && blocker.proceed()}>
						Discard and leave
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
