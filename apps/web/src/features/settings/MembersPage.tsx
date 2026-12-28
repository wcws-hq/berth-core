import { Key, ShieldCheck, Trash, UserPlus } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { z } from "zod";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, formatDateTime, formatRelative, SettingsBlock } from "@/features/org/shared-ui";
import { useCan, useMe } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { ConfirmDialog, Dialog, DialogContent, DialogFooter } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import { memberGuard, resetLinkGuard, roleOptions } from "./members-model";
import { ResetLinkDialog, type ResetLinkTarget } from "./ResetLinkDialog";

const emailSchema = z.email("Enter a valid email address.");

function useCustomRoles() {
	const trpc = useTRPC();
	const can = useCan();
	const roles = useQuery({
		...trpc.role.list.queryOptions({ limit: 200 }),
		enabled: can("role:read"),
	});
	return roles.data?.items.map((r) => ({ id: r.id, name: r.name })) ?? [];
}

function InviteDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const me = useMe();
	const custom = useCustomRoles();
	const [email, setEmail] = useState("");
	const [role, setRole] = useState("developer");
	const [submitted, setSubmitted] = useState(false);

	const invite = useMutation(
		trpc.org.invite.mutationOptions({
			onSuccess: () => queryClient.invalidateQueries(trpc.org.invitations.pathFilter()),
		}),
	);

	const parsed = emailSchema.safeParse(email.trim());
	const options = roleOptions(custom, me.data?.org?.role);

	function close(next: boolean) {
		onOpenChange(next);
		if (!next) {
			setTimeout(() => {
				invite.reset();
				setEmail("");
				setRole("developer");
				setSubmitted(false);
			}, 200);
		}
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		if (!parsed.success) return;
		invite.mutate({ email: parsed.data, role });
	}

	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent
				title={invite.data ? "Invitation created" : "Invite a member"}
				description={
					invite.data
						? "Send this link to the invited person. It is shown only now."
						: "They join with the role you choose. The link works once and expires in seven days."
				}
			>
				{invite.data ? (
					<div className="flex flex-col gap-4">
						<dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-y-2 text-[13px]">
							<dt className="text-muted">Email</dt>
							<dd className="num truncate text-fg">{invite.data.email}</dd>
							<dt className="text-muted">Role</dt>
							<dd className="text-fg">{invite.data.role}</dd>
							<dt className="text-muted">Expires</dt>
							<dd className="num text-fg">{formatDateTime(invite.data.expiresAt)}</dd>
						</dl>
						<Field
							label="Invite link"
							helper="No email is sent. Copy the link and share it yourself."
						>
							<Input
								mono
								readOnly
								value={invite.data.inviteUrl}
								onFocus={(e) => e.currentTarget.select()}
								trailing={<CopyButton value={invite.data.inviteUrl} label="Copy invite link" />}
							/>
						</Field>
						<DialogFooter>
							<Button variant="primary" onClick={() => close(false)}>
								Done
							</Button>
						</DialogFooter>
					</div>
				) : (
					<form
						onSubmit={submit}
						noValidate
						className="flex flex-col gap-4"
						aria-label="Invite member"
					>
						{invite.isError ? <FormAlert>{apiError(invite.error).message}</FormAlert> : null}
						<Field
							label="Email"
							error={submitted && !parsed.success ? "Enter a valid email address." : undefined}
						>
							<Input
								type="email"
								autoFocus
								autoComplete="off"
								placeholder="maren@halloran.supply"
								value={email}
								disabled={invite.isPending}
								onChange={(e) => setEmail(e.target.value)}
							/>
						</Field>
						<Field label="Role">
							<Select
								options={options}
								value={role}
								onValueChange={setRole}
								disabled={invite.isPending}
							/>
						</Field>
						<DialogFooter>
							<Button variant="ghost" onClick={() => close(false)} disabled={invite.isPending}>
								Cancel
							</Button>
							<Button
								type="submit"
								variant="primary"
								loading={invite.isPending}
								loadingLabel="Inviting"
							>
								Create invitation
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}

function MembersTable() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const me = useMe();
	const custom = useCustomRoles();
	const [removing, setRemoving] = useState<{ userId: string; email: string } | null>(null);
	const [resetting, setResetting] = useState<ResetLinkTarget | null>(null);
	const [demoting, setDemoting] = useState<{
		userId: string;
		email: string;
		role: string;
		label: string;
	} | null>(null);

	const members = useInfiniteQuery(
		trpc.org.members.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);

	const refresh = () => queryClient.invalidateQueries(trpc.org.members.pathFilter());
	const setRole = useMutation(
		trpc.org.setRole.mutationOptions({
			onSuccess: async (r) => {
				await refresh();
				toast.success("Role updated", { description: `Now ${r.roleLabel}.` });
			},
			onError: (e) =>
				toast.error("Could not change the role", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.org.removeMember.mutationOptions({
			onSuccess: async () => {
				await refresh();
				toast.success("Member removed");
			},
		}),
	);

	if (members.isPending) return <TableSkeleton rows={4} columns={5} />;
	if (members.isError) {
		return (
			<ErrorState
				title="Could not load members"
				error={members.error}
				onRetry={() => void members.refetch()}
				retrying={members.isFetching}
			/>
		);
	}

	const rows = members.data.pages.flatMap((p) => p.items);
	const actorRole = me.data?.org?.role;
	const canUpdate = can("member:update");
	const canRemove = can("member:delete");
	const canReset = can("member:reset_password");
	const resetGuard = (m: (typeof rows)[number]) =>
		resetLinkGuard({ target: m, actorUserId: me.data?.user.id, actorRole });

	return (
		<>
			<Table aria-label="Members">
				<TableHeader>
					<TableRow>
						<TableHead>Member</TableHead>
						<TableHead>Role</TableHead>
						<TableHead>2FA</TableHead>
						<TableHead>Joined</TableHead>
						<TableHead className="w-24">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((m) => {
						const guard = memberGuard({
							target: m,
							members: rows,
							hasMorePages: Boolean(members.hasNextPage),
							actorRole,
						});
						const isSelf = m.userId === me.data?.user.id;
						const options = roleOptions(custom, actorRole, { value: m.role, label: m.roleLabel });
						return (
							<TableRow key={m.id}>
								<TableCell>
									<div className="flex flex-col py-1">
										<span className="flex items-center gap-2 font-medium">
											{m.name}
											{isSelf ? <Badge size="sm">You</Badge> : null}
										</span>
										<span className="num text-xs text-muted">{m.email}</span>
									</div>
								</TableCell>
								<TableCell>
									{canUpdate && !guard.locked ? (
										<Select
											size="sm"
											className="w-44"
											options={options}
											value={m.role}
											disabled={setRole.isPending}
											onValueChange={(next) => {
												if (next === m.role) return;
												if (m.role === "owner") {
													setDemoting({
														userId: m.userId,
														email: m.email,
														role: next,
														label: options.find((o) => o.value === next)?.label ?? next,
													});
												} else {
													setRole.mutate({ userId: m.userId, role: next });
												}
											}}
										/>
									) : (
										<Tooltip content={guard.reason ?? "You cannot change roles"}>
											<span className="inline-flex">
												<Badge tone={m.role === "owner" ? "accent" : "neutral"}>
													{m.roleLabel}
												</Badge>
											</span>
										</Tooltip>
									)}
								</TableCell>
								<TableCell>
									{m.twoFactorEnabled ? (
										<Badge tone="success" size="sm">
											<ShieldCheck weight="fill" className="size-3" /> On
										</Badge>
									) : (
										<span className="text-xs text-faint">Off</span>
									)}
								</TableCell>
								<TableCell mono className="text-muted">
									{formatDateTime(m.createdAt)}
								</TableCell>
								<TableCell>
									<div className="flex items-center justify-end gap-1">
										{canReset ? (
											<Tooltip content={resetGuard(m).reason ?? "Create a reset link"}>
												<span className="inline-flex">
													<IconButton
														label={`Create reset link for ${m.email}`}
														icon={<Key />}
														size="sm"
														tooltip={false}
														disabled={resetGuard(m).locked}
														onClick={() => setResetting({ userId: m.userId, email: m.email })}
													/>
												</span>
											</Tooltip>
										) : null}
										{canRemove ? (
											<Tooltip
												content={guard.reason ?? (isSelf ? "Leave organization" : "Remove member")}
											>
												<span className="inline-flex">
													<IconButton
														label={`Remove ${m.email}`}
														icon={<Trash />}
														size="sm"
														tooltip={false}
														disabled={guard.locked}
														onClick={() => setRemoving({ userId: m.userId, email: m.email })}
													/>
												</span>
											</Tooltip>
										) : null}
									</div>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<LoadMore
				shown={rows.length}
				hasNextPage={Boolean(members.hasNextPage)}
				loading={members.isFetchingNextPage}
				onLoadMore={() => void members.fetchNextPage()}
			/>
			<ResetLinkDialog target={resetting} onOpenChange={(o) => !o && setResetting(null)} />
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(o) => !o && setRemoving(null)}
				title="Remove this member?"
				description={
					<>
						<span className="num text-fg">{removing?.email}</span> loses access to this organization
						immediately. Their account stays and they can be invited again.
					</>
				}
				confirmLabel="Remove member"
				tone="danger"
				onConfirm={async () => {
					if (!removing) return;
					try {
						await remove.mutateAsync({ userId: removing.userId });
					} catch (e) {
						toast.error("Could not remove the member", { description: apiError(e).message });
					}
				}}
			/>
			<ConfirmDialog
				open={demoting !== null}
				onOpenChange={(o) => !o && setDemoting(null)}
				title="Change an owner's role?"
				description={
					<>
						<span className="num text-fg">{demoting?.email}</span> will become{" "}
						<span className="text-fg">{demoting?.label}</span> and lose owner privileges.
					</>
				}
				confirmLabel="Change role"
				tone="danger"
				onConfirm={async () => {
					if (demoting)
						await setRole
							.mutateAsync({ userId: demoting.userId, role: demoting.role })
							.catch(() => undefined);
				}}
			/>
		</>
	);
}

function PendingInvitations() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [revoking, setRevoking] = useState<{ ref: string; email: string } | null>(null);
	const invitations = useInfiniteQuery(
		trpc.org.invitations.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const revoke = useMutation(
		trpc.org.revokeInvitation.mutationOptions({
			onSuccess: async () => {
				await queryClient.invalidateQueries(trpc.org.invitations.pathFilter());
				toast.success("Invitation revoked");
			},
		}),
	);

	if (invitations.isPending) return <TableSkeleton rows={2} columns={4} />;
	if (invitations.isError) {
		return (
			<ErrorState
				title="Could not load invitations"
				error={invitations.error}
				onRetry={() => void invitations.refetch()}
			/>
		);
	}
	const rows = invitations.data.pages.flatMap((p) => p.items);
	if (rows.length === 0) {
		return <p className="text-[13px] text-muted">No pending invitations.</p>;
	}
	return (
		<>
			<Table aria-label="Pending invitations">
				<TableHeader>
					<TableRow>
						<TableHead>Email</TableHead>
						<TableHead>Role</TableHead>
						<TableHead>Expires</TableHead>
						<TableHead className="w-12">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((i) => (
						<TableRow key={i.ref}>
							<TableCell mono>{i.email}</TableCell>
							<TableCell>
								<Badge>{i.role}</Badge>
							</TableCell>
							<TableCell mono className="text-muted">
								{formatRelative(i.expiresAt)}
							</TableCell>
							<TableCell>
								{can("member:delete") ? (
									<IconButton
										label={`Revoke invitation for ${i.email}`}
										icon={<Trash />}
										size="sm"
										onClick={() => setRevoking({ ref: i.ref, email: i.email })}
									/>
								) : null}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<LoadMore
				shown={rows.length}
				hasNextPage={Boolean(invitations.hasNextPage)}
				loading={invitations.isFetchingNextPage}
				onLoadMore={() => void invitations.fetchNextPage()}
			/>
			<ConfirmDialog
				open={revoking !== null}
				onOpenChange={(o) => !o && setRevoking(null)}
				title="Revoke this invitation?"
				description={
					<>
						The link sent to <span className="num text-fg">{revoking?.email}</span> stops working.
					</>
				}
				confirmLabel="Revoke invitation"
				tone="danger"
				onConfirm={async () => {
					if (!revoking) return;
					try {
						await revoke.mutateAsync({ ref: revoking.ref });
					} catch (e) {
						toast.error("Could not revoke the invitation", { description: apiError(e).message });
					}
				}}
			/>
		</>
	);
}

function MembersContent() {
	const can = useCan();
	const [inviting, setInviting] = useState(false);
	return (
		<>
			<SettingsBlock
				title="Members"
				tone="configuration"
				description="Everyone with access to this organization. Owners keep control: the last owner cannot be removed or demoted."
				aside={
					can("member:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<UserPlus className="size-4" />}
							onClick={() => setInviting(true)}
						>
							Invite
						</Button>
					) : null
				}
			>
				<MembersTable />
			</SettingsBlock>
			<SettingsBlock
				title="Pending invitations"
				description="Links that have not been used yet. The link itself is shown only when the invitation is created."
			>
				<PendingInvitations />
			</SettingsBlock>
			<InviteDialog open={inviting} onOpenChange={setInviting} />
		</>
	);
}

export function MembersPage() {
	return (
		<RequirePermission permission="member:read">
			<MembersContent />
		</RequirePermission>
	);
}
