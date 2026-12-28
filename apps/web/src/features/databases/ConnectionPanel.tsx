import { KeyReturn, ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { RevealedValue } from "@/features/integrations/RevealedValue";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { ENGINE_LABEL, maskConnectionString } from "./database-model";

function Row({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
	return (
		<div className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-3 border-b border-line-faint py-2.5 last:border-b-0">
			<dt className="text-[13px] text-muted">{label}</dt>
			<dd className="flex min-w-0 items-center justify-between gap-2">
				<span className={`min-w-0 truncate text-[13px] text-fg ${mono ? "num" : ""}`} title={value}>
					{value}
				</span>
				<CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
			</dd>
		</div>
	);
}

function MaskedString({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex flex-col gap-1.5">
			<span className="text-xs font-medium text-muted">{label}</span>
			<div className="flex min-h-8 items-center justify-between gap-2 rounded-md border border-line-strong bg-surface-1 py-1.5 pr-1 pl-2.5">
				<span className="num min-w-0 flex-1 text-[13px] leading-5 break-all text-fg">
					{maskConnectionString(value)}
				</span>
			</div>
		</div>
	);
}

/**
 * Host, port, user and a connection string whose password is masked. The password itself only
 * comes from `database.revealConnection`, which is audited server-side before it decrypts.
 * While external access is on, the external address and its masked string show too.
 */
export function ConnectionPanel({
	databaseId,
	databaseName,
}: {
	databaseId: string;
	databaseName: string;
}) {
	const trpc = useTRPC();
	const can = useCan();
	const connection = useQuery(trpc.database.connection.queryOptions({ id: databaseId }));
	const reveal = useMutation(trpc.database.revealConnection.mutationOptions());
	const { reset } = reveal;
	const hide = useCallback(() => reset(), [reset]);
	const [changing, setChanging] = useState(false);

	if (connection.isPending) {
		return (
			<div className="flex flex-col gap-3" aria-busy="true">
				{["a", "b", "c", "d", "e"].map((k) => (
					<Skeleton key={k} className="h-9 w-full" />
				))}
			</div>
		);
	}
	if (connection.isError) {
		return (
			<ErrorState
				title="Could not load the connection details"
				error={connection.error}
				onRetry={() => void connection.refetch()}
				retrying={connection.isFetching}
			/>
		);
	}

	const c = connection.data;
	const secret = reveal.data;
	const external = c.external ?? null;
	const canChange = can("secret:update") && can("service:update");
	return (
		<div className="flex flex-col gap-4">
			<dl>
				<Row label="Engine" value={ENGINE_LABEL[c.engine]} mono={false} />
				<Row label="Host" value={c.host} />
				<Row label="Port" value={String(c.port)} />
				<Row label="User" value={c.username} />
				<Row label="Database" value={c.databaseName} />
			</dl>
			<p className="text-xs leading-relaxed text-muted">
				{external
					? "Reachable by name from other services in the same environment, and from outside through the external address below."
					: "Reachable by name from other services in the same environment only. It is not published on the node."}
			</p>

			<div className="flex flex-col gap-1.5">
				<span className="text-xs font-medium text-muted">Connection string</span>
				{secret ? (
					<RevealedValue label="Connection string" value={secret.connectionString} onHide={hide} />
				) : (
					<div className="flex min-h-8 items-center justify-between gap-2 rounded-md border border-line-strong bg-surface-1 py-1.5 pr-1 pl-2.5">
						<span className="num min-w-0 flex-1 text-[13px] leading-5 break-all text-fg">
							{maskConnectionString(c.connectionString)}
						</span>
					</div>
				)}
			</div>

			{external ? (
				<div className="flex flex-col gap-1.5">
					{secret?.externalConnectionString ? (
						<>
							<span className="text-xs font-medium text-muted">External connection string</span>
							<RevealedValue
								label="External connection string"
								value={secret.externalConnectionString}
								onHide={hide}
							/>
						</>
					) : (
						<MaskedString label="External connection string" value={external.connectionString} />
					)}
					<p className="text-xs text-faint">
						{external.host
							? `Host ${external.host}, port ${external.port}.`
							: `Berth does not know the public address of this server. Use its address with port ${external.port}.`}
					</p>
				</div>
			) : null}

			{secret ? (
				<div className="flex flex-col gap-1.5">
					<span className="text-xs font-medium text-muted">Password</span>
					<RevealedValue label="Password" value={secret.password} onHide={hide} />
					{secret.rootPassword ? (
						<>
							<span className="mt-2 text-xs font-medium text-muted">Root password</span>
							<RevealedValue label="Root password" value={secret.rootPassword} onHide={hide} />
						</>
					) : null}
					<p className="text-xs text-faint">
						Hidden again after 30 seconds. This reveal was written to the audit log.
					</p>
				</div>
			) : can("secret:reveal") ? (
				<div className="flex flex-col items-start gap-2">
					{reveal.isError ? <FormAlert>{apiError(reveal.error).message}</FormAlert> : null}
					<Button
						variant="outline"
						loading={reveal.isPending}
						loadingLabel="Revealing"
						leadingIcon={<ShieldCheck className="size-4" />}
						onClick={() => reveal.mutate({ id: databaseId })}
					>
						Reveal password
					</Button>
					<p className="text-xs text-faint">
						Stored as the secret <span className="num">{c.passwordSecret}</span>. Revealing it is
						audited.
					</p>
				</div>
			) : (
				<p className="text-xs text-faint">
					Revealing the password needs the secret:reveal permission.
				</p>
			)}

			{canChange ? (
				<div className="flex flex-col items-start gap-2 border-t border-line-faint pt-4">
					<Button
						variant="outline"
						leadingIcon={<KeyReturn className="size-4" />}
						onClick={() => setChanging(true)}
					>
						Change password
					</Button>
					<p className="text-xs text-faint">
						Sets a new generated password inside the running database and stores it.
					</p>
					<ChangePasswordDialog
						databaseId={databaseId}
						databaseName={databaseName}
						open={changing}
						onOpenChange={setChanging}
					/>
				</div>
			) : null}
		</div>
	);
}
