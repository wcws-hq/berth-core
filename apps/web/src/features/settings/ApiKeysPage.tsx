import { Key, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BUILTIN_ROLE_PERMISSIONS, type Permission } from "@wcws/shared";
import { type FormEvent, useState } from "react";
import { z } from "zod";
import { orderedPermissions } from "@/features/org/permissions";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, formatDateTime, formatRelative, SettingsBlock } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { ConfirmDialog, Dialog, DialogContent, DialogFooter } from "@/ui/dialog";
import { EmptyState } from "@/ui/empty-state";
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
import { ApiKeyReveal } from "./ApiKeyReveal";
import { PermissionPicker } from "./PermissionPicker";

const EXPIRY_OPTIONS = [
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "180", label: "180 days" },
	{ value: "365", label: "1 year" },
] as const;

const nameSchema = z.string().trim().min(1, "Enter a name.").max(64, "At most 64 characters.");

function readOnlyOf(held: ReadonlySet<Permission>): Set<Permission> {
	return new Set(BUILTIN_ROLE_PERMISSIONS.viewer.filter((p) => held.has(p)));
}

function CreateKeyDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [name, setName] = useState("");
	const [expiry, setExpiry] = useState("90");
	const [perms, setPerms] = useState<Set<Permission>>(() => readOnlyOf(can.permissions));
	const [submitted, setSubmitted] = useState(false);

	const create = useMutation(
		trpc.me.apiKeys.create.mutationOptions({
			onSuccess: () => queryClient.invalidateQueries(trpc.me.apiKeys.list.pathFilter()),
		}),
	);

	const parsedName = nameSchema.safeParse(name);

	function close() {
		onOpenChange(false);
		// Dropping the mutation result is what removes the key from memory.
		setTimeout(() => {
			create.reset();
			setName("");
			setExpiry("90");
			setPerms(readOnlyOf(can.permissions));
			setSubmitted(false);
		}, 200);
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		if (!parsedName.success || perms.size === 0) return;
		create.mutate({
			name: parsedName.data,
			expiresInDays: Number(expiry),
			permissions: orderedPermissions(perms),
		});
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => (next ? onOpenChange(true) : !create.data && close())}
		>
			<DialogContent
				size="lg"
				hideClose={Boolean(create.data)}
				title={create.data ? "Your new API key" : "Create an API key"}
				description={
					create.data
						? undefined
						: "A key acts as you, inside this organization, with only the permissions you pick."
				}
				onEscapeKeyDown={(e) => create.data && e.preventDefault()}
				onInteractOutside={(e) => create.data && e.preventDefault()}
			>
				{create.data ? (
					<ApiKeyReveal name={create.data.name} value={create.data.key} onDone={close} />
				) : (
					<form
						onSubmit={submit}
						noValidate
						className="flex flex-col gap-4"
						aria-label="Create API key"
					>
						{create.isError ? <FormAlert>{apiError(create.error).message}</FormAlert> : null}
						<div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
							<Field
								label="Name"
								error={
									submitted && !parsedName.success ? parsedName.error.issues[0]?.message : undefined
								}
							>
								<Input
									autoFocus
									placeholder="ci-deployer"
									value={name}
									disabled={create.isPending}
									onChange={(e) => setName(e.target.value)}
								/>
							</Field>
							<Field label="Expires">
								<Select
									options={EXPIRY_OPTIONS}
									value={expiry}
									onValueChange={setExpiry}
									disabled={create.isPending}
								/>
							</Field>
						</div>
						<div>
							<div className="mb-2 flex items-center justify-between gap-3">
								<h3 className="text-[13px] font-medium text-fg">Permissions</h3>
								<div className="flex items-center gap-1">
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setPerms(readOnlyOf(can.permissions))}
									>
										Read only
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setPerms(new Set(can.permissions))}
									>
										All of mine
									</Button>
									<Button size="sm" variant="ghost" onClick={() => setPerms(new Set())}>
										Clear
									</Button>
								</div>
							</div>
							<PermissionPicker
								value={perms}
								onChange={setPerms}
								available={can.permissions}
								disabled={create.isPending}
								className="max-h-[22rem] overflow-y-auto"
							/>
							{submitted && perms.size === 0 ? (
								<p role="alert" className="mt-2 text-xs text-danger">
									Pick at least one permission.
								</p>
							) : null}
						</div>
						<DialogFooter>
							<Button variant="ghost" onClick={close} disabled={create.isPending}>
								Cancel
							</Button>
							<Button
								type="submit"
								variant="primary"
								loading={create.isPending}
								loadingLabel="Creating"
							>
								Create key
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}

function KeysTable() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
	const keys = useQuery(trpc.me.apiKeys.list.queryOptions());
	const revoke = useMutation(
		trpc.me.apiKeys.delete.mutationOptions({
			onSuccess: async () => {
				await queryClient.invalidateQueries(trpc.me.apiKeys.list.pathFilter());
				toast.success("API key revoked");
			},
		}),
	);

	if (keys.isPending) return <TableSkeleton rows={3} columns={5} />;
	if (keys.isError) {
		return (
			<ErrorState
				title="Could not load API keys"
				error={keys.error}
				onRetry={() => void keys.refetch()}
				retrying={keys.isFetching}
			/>
		);
	}
	if (keys.data.length === 0) {
		return (
			<EmptyState
				icon={Key}
				title="No API keys yet"
				description="Create a key to use the CLI or call the API from CI. Keys never exceed the permissions of the person who creates them."
			/>
		);
	}

	const now = Date.now();
	return (
		<>
			<Table aria-label="API keys">
				<TableHeader>
					<TableRow>
						<TableHead>Name</TableHead>
						<TableHead>Key</TableHead>
						<TableHead>Permissions</TableHead>
						<TableHead>Expires</TableHead>
						<TableHead>Last used</TableHead>
						<TableHead className="w-12">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{keys.data.map((k) => {
						const expired = k.expiresAt !== null && new Date(k.expiresAt).getTime() < now;
						return (
							<TableRow key={k.id}>
								<TableCell className="font-medium">{k.name}</TableCell>
								<TableCell mono className="text-muted">
									{`${k.start ?? k.prefix ?? "wcws_"}...`}
								</TableCell>
								<TableCell>
									<Tooltip
										content={
											<span className="num max-w-xs break-words">
												{k.permissions.join(", ") || "none"}
											</span>
										}
									>
										<span className="inline-flex">
											<Badge mono>{k.permissions.length}</Badge>
										</span>
									</Tooltip>
								</TableCell>
								<TableCell mono className="text-muted">
									{expired ? (
										<Badge tone="danger" size="sm">
											Expired
										</Badge>
									) : k.expiresAt ? (
										formatDateTime(k.expiresAt)
									) : (
										"Never"
									)}
								</TableCell>
								<TableCell mono className="text-muted">
									{k.lastRequest ? formatRelative(k.lastRequest) : "Never"}
								</TableCell>
								<TableCell>
									{can("apiKey:delete") ? (
										<IconButton
											label={`Revoke ${k.name}`}
											icon={<Trash />}
											size="sm"
											onClick={() => setRevoking({ id: k.id, name: k.name ?? "this key" })}
										/>
									) : null}
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<ConfirmDialog
				open={revoking !== null}
				onOpenChange={(o) => !o && setRevoking(null)}
				title={`Revoke ${revoking?.name ?? "key"}?`}
				description="Anything using this key stops working immediately. This cannot be undone."
				confirmLabel="Revoke key"
				tone="danger"
				onConfirm={async () => {
					if (!revoking) return;
					try {
						await revoke.mutateAsync({ id: revoking.id });
					} catch (e) {
						toast.error("Could not revoke the key", { description: apiError(e).message });
					}
				}}
			/>
		</>
	);
}

function ApiKeysContent() {
	const can = useCan();
	const [creating, setCreating] = useState(false);
	return (
		<>
			<SettingsBlock
				title="API keys"
				tone="environment"
				description="Keys for the CLI and automation, bound to this organization. They stop working when their owner leaves it."
				aside={
					can("apiKey:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setCreating(true)}
						>
							New key
						</Button>
					) : null
				}
			>
				<KeysTable />
			</SettingsBlock>
			{creating ? <CreateKeyDialog open={creating} onOpenChange={setCreating} /> : null}
		</>
	);
}

export function ApiKeysPage() {
	return (
		<RequirePermission permission="apiKey:read">
			<ApiKeysContent />
		</RequirePermission>
	);
}
