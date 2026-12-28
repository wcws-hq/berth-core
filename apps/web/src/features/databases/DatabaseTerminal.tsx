import { LockKey, Terminal as TerminalIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { useCan } from "@/features/org/use-me";
import { actionStates } from "@/features/runtime/service-status-model";
import { AuditNotice, TerminalSession } from "@/features/runtime/TerminalTab";
import { useServiceStatus } from "@/features/runtime/use-service-status";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { CLIENT_LABEL, type EngineId } from "./database-model";

/**
 * The engine's own client (psql, mysql, mariadb, mongosh, redis-cli) in the database container, over the audited
 * terminal socket with `mode=engine`. The server starts the client with the credentials of the container's own
 * environment, so nothing secret is typed here or travels through this page.
 */
export function DatabaseTerminal({
	databaseId,
	engine,
	autoOpen,
}: {
	databaseId: string;
	engine: EngineId;
	/** Start a session as soon as the tab shows (the header's Terminal button). */
	autoOpen: boolean;
}) {
	const can = useCan();
	const status = useServiceStatus(databaseId);
	const [session, setSession] = useState<number | null>(autoOpen ? 1 : null);
	const client = CLIENT_LABEL[engine];
	const state = actionStates(status.data, {
		canDeploy: true,
		canTerminal: can("terminal:exec"),
		sourceType: "image",
	}).terminal;

	if (can.loaded && !can("terminal:exec")) {
		return (
			<EmptyState
				variant="inline"
				tone="terminal"
				icon={LockKey}
				title="You do not have access to the terminal"
				description={
					<>
						Opening a database client needs the <span className="num text-fg">terminal:exec</span>{" "}
						permission, which only owners have by default. An owner can grant it to a custom role.
					</>
				}
			/>
		);
	}
	return (
		<div className="flex flex-col gap-5">
			<AuditNotice target="database" />
			{session === null ? (
				<EmptyState
					icon={TerminalIcon}
					tone="terminal"
					title={`Open ${client} on this database`}
					description={
						state.reason ??
						`Starts ${client} inside the database container, already signed in as the database user. The database must be running on an online node.`
					}
					actions={
						<Button
							variant="primary"
							disabled={state.disabled}
							title={state.reason ?? undefined}
							leadingIcon={<TerminalIcon className="size-4" />}
							onClick={() => setSession(1)}
						>
							Open terminal
						</Button>
					}
				/>
			) : (
				<TerminalSession
					key={session}
					serviceId={databaseId}
					mode="engine"
					onReconnect={() => setSession((n) => (n ?? 0) + 1)}
					onClose={() => setSession(null)}
				/>
			)}
		</div>
	);
}
