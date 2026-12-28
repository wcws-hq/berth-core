import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { z } from "zod";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, formatDateTime, SettingsBlock } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";

const nameSchema = z.string().trim().min(1, "Enter a name.").max(80, "At most 80 characters.");

function OrganizationForm() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const org = useQuery(trpc.org.get.queryOptions());
	const [name, setName] = useState("");
	const [touched, setTouched] = useState(false);

	useEffect(() => {
		if (org.data) setName(org.data.name);
	}, [org.data]);

	const update = useMutation(
		trpc.org.update.mutationOptions({
			onSuccess: async (row) => {
				setName(row.name);
				await Promise.all([
					queryClient.invalidateQueries(trpc.org.get.queryFilter()),
					queryClient.invalidateQueries(trpc.me.get.queryFilter()),
				]);
				toast.success("Organization updated");
			},
		}),
	);

	if (org.isPending) return <Skeleton className="h-48 w-full" />;
	if (org.isError) {
		return (
			<ErrorState
				title="Could not load the organization"
				error={org.error}
				onRetry={() => void org.refetch()}
				retrying={org.isFetching}
			/>
		);
	}

	const data = org.data;
	const parsed = nameSchema.safeParse(name);
	const dirty = name.trim() !== data.name;
	const canEdit = can("organization:update");

	function submit(e: FormEvent) {
		e.preventDefault();
		setTouched(true);
		if (!parsed.success || !dirty) return;
		update.mutate({ name: parsed.data });
	}

	return (
		<>
			<SettingsBlock
				title="Identity"
				description="The name appears in the organization switcher and in invitations."
			>
				<form
					onSubmit={submit}
					noValidate
					className="flex max-w-md flex-col gap-5"
					aria-label="Organization"
				>
					{update.isError ? <FormAlert>{apiError(update.error).message}</FormAlert> : null}
					<Field
						label="Name"
						error={touched && !parsed.success ? parsed.error.issues[0]?.message : undefined}
					>
						<Input
							value={name}
							disabled={!canEdit || update.isPending}
							onChange={(e) => setName(e.target.value)}
							onBlur={() => setTouched(true)}
						/>
					</Field>
					<Field
						label="Slug"
						helper="Part of every container and namespace name, so it cannot be changed."
					>
						<Input
							mono
							readOnly
							value={data.slug}
							trailing={<CopyButton value={data.slug} label="Copy slug" />}
						/>
					</Field>
					{canEdit ? (
						<div>
							<Button
								type="submit"
								variant="primary"
								loading={update.isPending}
								loadingLabel="Saving"
								disabled={!dirty}
							>
								Save changes
							</Button>
						</div>
					) : (
						<p className="text-xs text-faint">
							You need the organization:update permission to rename it.
						</p>
					)}
				</form>
			</SettingsBlock>
			<SettingsBlock title="Details">
				<dl className="grid max-w-md grid-cols-[8rem_minmax(0,1fr)] gap-y-3 text-[13px]">
					<dt className="text-muted">Identifier</dt>
					<dd className="num truncate text-fg">{data.id}</dd>
					<dt className="text-muted">Members</dt>
					<dd className="num text-fg">{data.memberCount}</dd>
					<dt className="text-muted">Your role</dt>
					<dd>
						<Badge tone="accent">{data.yourRole}</Badge>
					</dd>
					<dt className="text-muted">Created</dt>
					<dd className="num text-fg">{formatDateTime(data.createdAt)}</dd>
				</dl>
			</SettingsBlock>
		</>
	);
}

export function OrganizationPage() {
	return (
		<RequirePermission permission="organization:read">
			<OrganizationForm />
		</RequirePermission>
	);
}
