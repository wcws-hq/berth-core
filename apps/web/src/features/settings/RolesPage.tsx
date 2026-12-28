import { LockSimple, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { BUILTIN_ROLES, Permission } from "@wcws/shared";
import { type FormEvent, useEffect, useState } from "react";
import { z } from "zod";
import { LoadMore } from "@/features/org/LoadMore";
import { orderedPermissions, toPermissionSet } from "@/features/org/permissions";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { PermissionPicker } from "./PermissionPicker";

const BUILTIN_COPY: Record<(typeof BUILTIN_ROLES)[number], string> = {
	owner: "Full control, including deleting the organization. The last owner cannot be removed.",
	admin: "Everything except deleting the organization and opening terminals.",
	developer:
		"Builds and deploys services, manages secrets and domains. No member or role management.",
	viewer: "Read-only access to everything except secrets, audit and platform logs.",
};

const roleFormSchema = z.object({
	name: z
		.string()
		.trim()
		.min(2, "At least 2 characters.")
		.max(40, "At most 40 characters.")
		.regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, "Letters, digits, spaces, dot, dash and underscore."),
	description: z.string().max(280, "At most 280 characters."),
});

type Selection =
	| { kind: "builtin"; name: (typeof BUILTIN_ROLES)[number] }
	| { kind: "custom"; id: string }
	| { kind: "new" };

interface CustomRole {
	id: string;
	name: string;
	description: string;
	permissions: string[];
}

function RoleEditor({
	customRole: role,
	onDone,
}: {
	customRole: CustomRole | null;
	onDone: (selection: Selection) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [name, setName] = useState(role?.name ?? "");
	const [description, setDescription] = useState(role?.description ?? "");
	const [perms, setPerms] = useState<Set<Permission>>(() =>
		toPermissionSet(role?.permissions ?? []),
	);
	const [submitted, setSubmitted] = useState(false);
	const [deleting, setDeleting] = useState(false);

	useEffect(() => {
		setName(role?.name ?? "");
		setDescription(role?.description ?? "");
		setPerms(toPermissionSet(role?.permissions ?? []));
		setSubmitted(false);
	}, [role]);

	const refresh = () => queryClient.invalidateQueries(trpc.role.list.pathFilter());
	const create = useMutation(
		trpc.role.create.mutationOptions({
			onSuccess: async (created) => {
				await refresh();
				toast.success("Role created");
				onDone({ kind: "custom", id: created.id });
			},
		}),
	);
	const update = useMutation(
		trpc.role.update.mutationOptions({
			onSuccess: async () => {
				await refresh();
				toast.success("Role saved");
			},
		}),
	);
	const remove = useMutation(
		trpc.role.delete.mutationOptions({
			onSuccess: async () => {
				await refresh();
				toast.success("Role deleted");
				onDone({ kind: "builtin", name: "viewer" });
			},
		}),
	);

	const parsed = roleFormSchema.safeParse({ name, description });
	const errors = parsed.success
		? {}
		: Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
	const busy = create.isPending || update.isPending;
	const canWrite = role ? can("role:update") : can("role:create");
	const failure = create.error ?? update.error;

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		if (!parsed.success) return;
		const body = { ...parsed.data, permissions: orderedPermissions(perms) };
		if (role) update.mutate({ id: role.id, ...body });
		else create.mutate(body);
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex flex-col gap-5"
			aria-label={role ? "Edit role" : "New role"}
		>
			{failure ? <FormAlert>{apiError(failure).message}</FormAlert> : null}
			<div className="grid gap-4 sm:grid-cols-2">
				<Field label="Name" error={submitted ? errors.name : undefined}>
					<Input
						value={name}
						disabled={!canWrite || busy}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field label="Description" error={submitted ? errors.description : undefined}>
					<Input
						value={description}
						disabled={!canWrite || busy}
						onChange={(e) => setDescription(e.target.value)}
					/>
				</Field>
			</div>
			<div>
				<div className="mb-2 flex items-baseline justify-between">
					<h3 className="text-[13px] font-medium text-fg">Permissions</h3>
					<span className="num text-xs text-faint">{perms.size} selected</span>
				</div>
				<p className="mb-3 text-xs text-muted">
					You can only grant permissions you hold yourself; the others are dimmed.
				</p>
				<PermissionPicker
					value={perms}
					onChange={setPerms}
					available={can.permissions}
					disabled={!canWrite || busy}
				/>
			</div>
			{canWrite || (role && can("role:delete")) ? (
				<div className="flex items-center justify-between gap-3">
					{canWrite ? (
						<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
							{role ? "Save role" : "Create role"}
						</Button>
					) : (
						<span />
					)}
					{role && can("role:delete") ? (
						<Button
							variant="danger"
							leadingIcon={<Trash className="size-4" />}
							onClick={() => setDeleting(true)}
						>
							Delete role
						</Button>
					) : null}
				</div>
			) : null}
			{role ? (
				<ConfirmDialog
					open={deleting}
					onOpenChange={setDeleting}
					title={`Delete ${role.name}?`}
					description="Members must be moved to another role first; the API refuses to delete a role that is still assigned."
					confirmLabel="Delete role"
					tone="danger"
					onConfirm={async () => {
						try {
							await remove.mutateAsync({ id: role.id });
						} catch (e) {
							toast.error("Could not delete the role", { description: apiError(e).message });
						}
					}}
				/>
			) : null}
		</form>
	);
}

function RolesContent() {
	const trpc = useTRPC();
	const can = useCan();
	const [selection, setSelection] = useState<Selection>({ kind: "builtin", name: "owner" });
	const roles = useInfiniteQuery(
		trpc.role.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);

	if (roles.isPending) return <Skeleton className="h-96 w-full" />;
	if (roles.isError) {
		return (
			<ErrorState
				title="Could not load roles"
				error={roles.error}
				onRetry={() => void roles.refetch()}
				retrying={roles.isFetching}
			/>
		);
	}

	const builtin = roles.data.pages[0]?.builtin ?? [];
	const custom = roles.data.pages.flatMap((p) => p.items);
	const activeCustom =
		selection.kind === "custom" ? (custom.find((r) => r.id === selection.id) ?? null) : null;
	const activeBuiltin =
		selection.kind === "builtin" ? builtin.find((r) => r.name === selection.name) : undefined;

	const item = (active: boolean) =>
		cn(
			"flex w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-left text-[13px] transition-colors focus-ring",
			active ? "bg-white/[0.07] text-fg" : "text-muted hover:bg-white/[0.04] hover:text-fg",
		);

	return (
		<div className="grid gap-8 lg:grid-cols-[14rem_minmax(0,1fr)]">
			<div className="flex flex-col gap-5">
				<div>
					<p className="eyebrow mb-2 px-3">Built-in</p>
					<ul className="flex flex-col gap-0.5">
						{builtin.map((r) => (
							<li key={r.name}>
								<button
									type="button"
									className={item(selection.kind === "builtin" && selection.name === r.name)}
									onClick={() => setSelection({ kind: "builtin", name: r.name })}
								>
									<span className="capitalize">{r.name}</span>
									<LockSimple aria-hidden className="size-3.5 text-faint" />
								</button>
							</li>
						))}
					</ul>
				</div>
				<div>
					<div className="mb-2 flex items-center justify-between px-3">
						<p className="eyebrow">Custom</p>
						{can("role:create") ? (
							<button
								type="button"
								aria-label="New role"
								className="grid size-5 place-items-center rounded text-muted transition-colors hover:text-accent focus-ring"
								onClick={() => setSelection({ kind: "new" })}
							>
								<Plus className="size-3.5" />
							</button>
						) : null}
					</div>
					{custom.length === 0 && selection.kind !== "new" ? (
						<p className="px-3 text-xs leading-relaxed text-faint">
							No custom roles yet. Create one for a team that needs less than admin and more than
							viewer.
						</p>
					) : (
						<ul className="flex flex-col gap-0.5">
							{custom.map((r) => (
								<li key={r.id}>
									<button
										type="button"
										className={item(selection.kind === "custom" && selection.id === r.id)}
										onClick={() => setSelection({ kind: "custom", id: r.id })}
									>
										<span className="truncate">{r.name}</span>
										<span className="num text-[11px] text-faint">{r.permissions.length}</span>
									</button>
								</li>
							))}
							{selection.kind === "new" ? (
								<li className={item(true)}>
									<span className="italic">New role</span>
								</li>
							) : null}
						</ul>
					)}
					<LoadMore
						shown={custom.length}
						hasNextPage={Boolean(roles.hasNextPage)}
						loading={roles.isFetchingNextPage}
						onLoadMore={() => void roles.fetchNextPage()}
					/>
				</div>
			</div>
			<div className="min-w-0">
				{activeBuiltin ? (
					<div className="flex flex-col gap-4">
						<div>
							<h2 className="flex items-center gap-2 text-[15px] font-medium text-fg capitalize">
								{activeBuiltin.name}
								<Badge size="sm">Built in</Badge>
							</h2>
							<p className="mt-1 max-w-[60ch] text-[13px] text-muted">
								{BUILTIN_COPY[activeBuiltin.name as keyof typeof BUILTIN_COPY]} Built-in roles are
								fixed and cannot be edited.
							</p>
						</div>
						<PermissionPicker value={toPermissionSet(activeBuiltin.permissions)} />
					</div>
				) : selection.kind === "new" ? (
					<div className="flex flex-col gap-4">
						<h2 className="text-[15px] font-medium text-fg">New custom role</h2>
						<RoleEditor key="new" customRole={null} onDone={setSelection} />
					</div>
				) : activeCustom ? (
					<div className="flex flex-col gap-4">
						<h2 className="text-[15px] font-medium text-fg">{activeCustom.name}</h2>
						<RoleEditor key={activeCustom.id} customRole={activeCustom} onDone={setSelection} />
					</div>
				) : (
					<p className="text-[13px] text-muted">That role no longer exists.</p>
				)}
			</div>
		</div>
	);
}

export function RolesPage() {
	return (
		<RequirePermission permission="role:read">
			<RolesContent />
		</RequirePermission>
	);
}
