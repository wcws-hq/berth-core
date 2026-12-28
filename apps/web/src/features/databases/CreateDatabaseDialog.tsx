import { CaretDown, Info, LockKey } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { TargetFields } from "@/features/templates/TargetFields";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import {
	type CreateDatabaseErrors,
	type CreateDatabaseValues,
	ENGINE_LABEL,
	type EngineId,
	formatMemory,
	SIZES,
	type SizeId,
	sizeMemoryMiB,
	suggestName,
	toCreateBody,
	validateCreateDatabase,
} from "./database-model";

export interface CreateDatabaseDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Preselects the environment-level choice when opened from a project. */
	defaults?: { projectId?: string; environmentId?: string };
}

export function CreateDatabaseDialog(props: CreateDatabaseDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, defaults }: CreateDatabaseDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const catalog = useQuery(
		trpc.database.catalog.queryOptions(undefined, { staleTime: 10 * 60_000 }),
	);
	const [projectId, setProjectId] = useState(defaults?.projectId ?? "");
	const [values, setValues] = useState<CreateDatabaseValues>({
		engine: "postgres",
		version: "",
		name: suggestName("postgres"),
		size: "small",
		environmentId: defaults?.environmentId ?? "",
		nodeId: "",
		advanced: false,
		databaseName: "",
		username: "",
		volumeGiB: "",
		memoryMiB: "",
	});
	const [nameTouched, setNameTouched] = useState(false);
	const [errors, setErrors] = useState<CreateDatabaseErrors & Record<string, string | undefined>>(
		{},
	);
	const patch = useCallback(
		(p: Partial<CreateDatabaseValues>) => setValues((v) => ({ ...v, ...p })),
		[],
	);
	const onTarget = useCallback(
		(t: { projectId?: string; environmentId?: string; nodeId?: string }) => {
			if (t.projectId !== undefined) setProjectId(t.projectId);
			const { projectId: _ignored, ...rest } = t;
			patch(rest);
		},
		[patch],
	);

	const create = useMutation(
		trpc.database.create.mutationOptions({
			onSuccess: (db) => {
				void queryClient.invalidateQueries(trpc.database.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				if (db.deployError) {
					toast.warn(`${db.name} was created but not deployed`, { description: db.deployError });
				} else {
					toast.success(`${ENGINE_LABEL[db.engine]} ${db.version} is deploying`, {
						description: db.name,
					});
				}
				onOpenChange(false);
				void navigate(`/databases/${db.id}`);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "name")),
		}),
	);

	const engines = catalog.data ?? [];
	const engine = engines.find((e) => e.engine === values.engine);
	const version = values.version !== "" ? values.version : (engine?.defaultVersion ?? "");
	const needsSecretCreate = !can("secret:create");

	function pickEngine(next: EngineId) {
		const info = engines.find((e) => e.engine === next);
		patch({
			engine: next,
			version: info?.defaultVersion ?? "",
			...(nameTouched ? {} : { name: suggestName(next) }),
		});
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		const next = { ...values, version };
		const found = validateCreateDatabase(next);
		if (Object.keys(found).length > 0) {
			setErrors({ ...found, ...(projectId === "" ? { projectId: "Pick a project." } : {}) });
			return;
		}
		setErrors({});
		create.mutate(toCreateBody(next));
	}

	const busy = create.isPending;
	return (
		<DialogContent
			size="lg"
			title="New database"
			description="Runs as a managed workload with generated credentials and a persistent volume."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5" aria-label="New database">
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				{needsSecretCreate ? (
					<FormAlert tone="warn">
						Creating a database stores its credentials as secrets, which needs the secret:create
						permission. You do not have it.
					</FormAlert>
				) : null}

				<div className="flex flex-col gap-2">
					<span className="text-[13px] font-medium text-fg">Engine</span>
					{catalog.isPending ? (
						<Skeleton className="h-10 w-full" />
					) : catalog.isError ? (
						<FormAlert>{apiError(catalog.error).message}</FormAlert>
					) : (
						<div
							role="radiogroup"
							aria-label="Engine"
							className="grid grid-cols-2 gap-2 sm:grid-cols-5"
						>
							{engines.map((e) => (
								<button
									key={e.engine}
									type="button"
									aria-pressed={values.engine === e.engine}
									disabled={busy}
									onClick={() => pickEngine(e.engine)}
									className={cn(
										"flex h-14 flex-col items-start justify-center rounded-lg border px-3 text-left transition-colors focus-ring",
										values.engine === e.engine
											? "border-accent-line bg-accent-soft"
											: "border-line-strong hover:bg-white/[0.04]",
									)}
								>
									<span className="text-[13px] font-medium text-fg">{e.label}</span>
									<span className="num text-[11px] text-faint">port {e.port}</span>
								</button>
							))}
						</div>
					)}
					{engine && !engine.backups ? (
						<p className="flex items-start gap-1.5 text-xs text-muted">
							<Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
							Redis relies on its own persistence. Scheduled backups are not available for it.
						</p>
					) : null}
				</div>

				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Version" required error={errors.version ?? null}>
						<Select
							disabled={busy || !engine}
							value={version}
							options={(engine?.versions ?? []).map((v) => ({
								value: v.version,
								label: v.version,
								hint: v.version === engine?.defaultVersion ? "default" : undefined,
							}))}
							onValueChange={(v) => patch({ version: v })}
						/>
					</Field>
					<Field
						label="Name"
						required
						error={errors.name ?? null}
						helper="Other services in the environment connect to this host name."
					>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							value={values.name}
							disabled={busy}
							onChange={(e) => {
								setNameTouched(true);
								patch({ name: e.target.value });
							}}
						/>
					</Field>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-[13px] font-medium text-fg" id="db-size-label">
						Size
					</span>
					<RadioGroup
						aria-labelledby="db-size-label"
						className="grid-cols-1 sm:grid-cols-3"
						value={values.size}
						onValueChange={(size) => patch({ size: size as SizeId })}
						disabled={busy}
					>
						{(Object.entries(SIZES) as [SizeId, (typeof SIZES)[SizeId]][]).map(([id, s]) => (
							<div key={id} className="rounded-lg border border-line-strong px-3 py-2.5">
								<RadioItem
									value={id}
									label={s.label}
									description={
										<span className="num">
											{s.volumeGiB} GiB disk, {formatMemory(sizeMemoryMiB(values.engine, id))}{" "}
											memory
										</span>
									}
								/>
							</div>
						))}
					</RadioGroup>
				</div>

				<TargetFields
					value={{ projectId, environmentId: values.environmentId, nodeId: values.nodeId }}
					onChange={onTarget}
					errors={{
						projectId: errors.projectId,
						environmentId: errors.environmentId,
						nodeId: errors.nodeId,
					}}
					disabled={busy}
				/>

				<div className="flex flex-col gap-3 border-t pt-4">
					<button
						type="button"
						aria-expanded={values.advanced}
						onClick={() => patch({ advanced: !values.advanced })}
						className="flex w-fit items-center gap-1.5 rounded text-[13px] font-medium text-muted transition-colors hover:text-fg focus-ring"
					>
						<CaretDown
							aria-hidden
							className={cn("size-3.5 transition-transform", values.advanced && "rotate-180")}
						/>
						Advanced
					</button>
					{values.advanced ? (
						<div className="grid gap-4 sm:grid-cols-2">
							<Field
								label="Database name"
								error={errors.databaseName ?? null}
								helper="Defaults to the service name."
							>
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									value={values.databaseName}
									disabled={busy}
									onChange={(e) => patch({ databaseName: e.target.value })}
								/>
							</Field>
							<Field label="User" error={errors.username ?? null} helper="Defaults to app.">
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									value={values.username}
									disabled={busy}
									onChange={(e) => patch({ username: e.target.value })}
								/>
							</Field>
							<Field
								label="Disk (GiB)"
								error={errors.volumeGiB ?? null}
								helper="Overrides the size preset."
							>
								<Input
									mono
									inputMode="numeric"
									autoComplete="off"
									value={values.volumeGiB}
									disabled={busy}
									onChange={(e) => patch({ volumeGiB: e.target.value })}
								/>
							</Field>
							<Field
								label="Memory (MiB)"
								error={errors.memoryMiB ?? null}
								helper="Overrides the size preset."
							>
								<Input
									mono
									inputMode="numeric"
									autoComplete="off"
									value={values.memoryMiB}
									disabled={busy}
									onChange={(e) => patch({ memoryMiB: e.target.value })}
								/>
							</Field>
						</div>
					) : null}
				</div>

				<p className="flex items-start gap-2 text-xs leading-relaxed text-muted">
					<LockKey aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />A strong password
					is generated and stored encrypted as a secret of the environment. You can reveal it from
					the database page, and every reveal is audited.
				</p>

				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						type="submit"
						variant="primary"
						loading={busy}
						loadingLabel="Creating"
						disabled={needsSecretCreate}
					>
						Create database
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
