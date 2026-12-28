import { Desktop } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { authClient } from "@/auth/client";
import { useAuthSession } from "@/auth/session";
import { formatDateTime, formatRelative } from "@/features/org/shared-ui";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { authCall } from "./auth-call";
import { describeUserAgent } from "./user-agent";

const KEY = ["auth", "sessions"] as const;

export function SessionsSection() {
	const queryClient = useQueryClient();
	const { session } = useAuthSession();
	const [revokeOthers, setRevokeOthers] = useState(false);
	const sessions = useQuery({
		queryKey: KEY,
		queryFn: async () =>
			(await authCall(authClient.listSessions(), "Could not load sessions.")) ?? [],
	});
	const revoke = useMutation({
		mutationFn: async (token: string) => {
			await authCall(authClient.revokeSession({ token }), "Could not end the session.");
		},
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: KEY });
			toast.success("Session ended");
		},
		onError: (e) => toast.error("Could not end the session", { description: e.message }),
	});
	const revokeAll = useMutation({
		mutationFn: async () => {
			await authCall(authClient.revokeOtherSessions(), "Could not end the other sessions.");
		},
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: KEY });
			toast.success("Other sessions ended");
		},
	});

	if (sessions.isPending) return <Skeleton className="h-28 w-full" />;
	if (sessions.isError) {
		return (
			<ErrorState
				title="Could not load sessions"
				error={sessions.error}
				onRetry={() => void sessions.refetch()}
			/>
		);
	}

	const currentToken = session?.session.token;
	const others = sessions.data.filter((s) => s.token !== currentToken);

	return (
		<div className="flex flex-col gap-4">
			<ul className="divide-y divide-line rounded-lg border" aria-label="Active sessions">
				{sessions.data.map((s) => {
					const current = s.token === currentToken;
					return (
						<li key={s.id} className="flex items-center justify-between gap-3 px-3.5 py-3">
							<div className="flex min-w-0 items-center gap-3">
								<Desktop aria-hidden className="size-4 shrink-0 text-faint" />
								<div className="min-w-0">
									<p className="flex items-center gap-2 truncate text-[13px] font-medium text-fg">
										{describeUserAgent(s.userAgent)}
										{current ? (
											<Badge tone="accent" size="sm">
												This device
											</Badge>
										) : null}
									</p>
									<p className="num text-xs text-muted">
										{s.ipAddress ?? "unknown address"} · started{" "}
										{formatDateTime(new Date(s.createdAt).toISOString())} · expires{" "}
										{formatRelative(new Date(s.expiresAt).toISOString())}
									</p>
								</div>
							</div>
							{current ? null : (
								<Button
									size="sm"
									variant="outline"
									loading={revoke.isPending && revoke.variables === s.token}
									onClick={() => revoke.mutate(s.token)}
								>
									End session
								</Button>
							)}
						</li>
					);
				})}
			</ul>
			{others.length > 0 ? (
				<div>
					<Button variant="danger" onClick={() => setRevokeOthers(true)}>
						End all other sessions
					</Button>
				</div>
			) : null}
			<ConfirmDialog
				open={revokeOthers}
				onOpenChange={setRevokeOthers}
				title="End all other sessions?"
				description="Every other browser and device is signed out. This session stays signed in."
				confirmLabel="End sessions"
				tone="danger"
				onConfirm={async () => {
					try {
						await revokeAll.mutateAsync();
					} catch (e) {
						toast.error("Could not end the other sessions", {
							description: e instanceof Error ? e.message : undefined,
						});
					}
				}}
			/>
		</div>
	);
}
