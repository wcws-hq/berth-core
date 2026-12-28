import { ArrowRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import * as RadioPrimitive from "@radix-ui/react-radio-group";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { ConnectionPanel } from "@/features/databases/ConnectionPanel";
import {
	ENGINE_BLURB,
	ENGINE_LABEL,
	type EngineId,
	formatMemory,
	SIZE_BLURB,
	SIZES,
	type SizeId,
	sizeMemoryMiB,
	suggestName,
	toCreateBody,
	validateCreateDatabase,
} from "@/features/databases/database-model";
import { EngineMark } from "@/features/databases/EngineMark";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { useNodeOptions } from "@/features/services/use-nodes";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { DATABASE_ENGINES, missingPermissionMessage } from "./guided-model";
import { newPath } from "./new-paths";
import { useGuidedDeploy } from "./use-guided-deploy";
import { type Target, WhereLine } from "./WhereLine";

export interface CreatedDatabaseView {
	id: string;
	name: string;
	engine: EngineId;
	version: string;
	deployError: string | null;
}

/** What to do after the database exists: its connection details and the two obvious next steps. */
export function DatabaseCreated({ created }: { created: CreatedDatabaseView }) {
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
			<PageHeader
				title="Your database is ready to set up"
				description={`${ENGINE_LABEL[created.engine]} ${created.version}, named ${created.name}.`}
			/>
			{created.deployError ? (
				<p role="alert" className="flex items-start gap-2 text-[13px] text-warn">
					<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
					It was created but did not start: {created.deployError} Open it to start it again.
				</p>
			) : (
				<p role="status" className="flex items-center gap-2 text-[13px] text-muted">
					<CheckCircle aria-hidden className="size-4 shrink-0 text-accent" weight="fill" />
					It is starting now. This takes a few seconds.
				</p>
			)}
			<section aria-label="Connection details" className="flex flex-col gap-3">
				<h2 className="text-[15px] font-medium tracking-tight text-fg">Connection details</h2>
				<div className="rounded-lg border bg-surface-1 p-4">
					<ConnectionPanel databaseId={created.id} databaseName={created.name} />
				</div>
			</section>
			<section aria-label="Next steps" className="flex flex-col gap-3">
				<h2 className="text-[15px] font-medium tracking-tight text-fg">What next</h2>
				<div className="flex flex-wrap items-center gap-3">
					<Button
						asChild
						variant="primary"
						trailingIcon={<ArrowRight aria-hidden className="size-4" />}
					>
						<Link to={`${newPath("git")}?database=${created.id}`}>Connect an app</Link>
					</Button>
					<Button asChild variant="outline">
						<Link to={`/databases/${created.id}?tab=dataImport`}>Import data</Link>
					</Button>
					<Button asChild variant="ghost">
						<Link to={`/databases/${created.id}`}>Open the database page</Link>
					</Button>
				</div>
				<p className="text-xs text-muted">
					Connect an app starts the app flow with this database already chosen.{" "}
					<Link
						to={`${newPath("image")}?database=${created.id}`}
						className="underline underline-offset-4"
					>
						Use a Docker image instead
					</Link>
				</p>
			</section>
		</div>
	);
}

export function NewDatabasePage() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [params] = useSearchParams();
	const nodes = useNodeOptions();
	const { prepare } = useGuidedDeploy();
	const [target, setTarget] = useState<Target | null>(null);
	const [nodeId, setNodeId] = useState("");
	const [engine, setEngine] = useState<EngineId>("postgres");
	const [name, setName] = useState<string | null>(null);
	const [version, setVersion] = useState<string | null>(null);
	const [changingVersion, setChangingVersion] = useState(false);
	const [size, setSize] = useState<SizeId>("small");
	const [errors, setErrors] = useState<Record<string, string | undefined>>({});
	const [created, setCreated] = useState<CreatedDatabaseView | null>(null);
	const [working, setWorking] = useState(false);
	const nameRef = useRef<HTMLInputElement>(null);

	const catalog = useQuery(
		trpc.database.catalog.queryOptions(undefined, { staleTime: 10 * 60_000 }),
	);
	const create = useMutation(trpc.database.create.mutationOptions());
	const info = catalog.data?.find((e) => e.engine === engine);
	const shownName = name ?? suggestName(engine);
	const shownVersion = version ?? info?.defaultVersion ?? "";

	const needed =
		target?.kind === "new"
			? ([
					"service:create",
					"secret:create",
					"node:read",
					"project:create",
					"environment:create",
				] as const)
			: (["service:create", "secret:create", "node:read"] as const);
	const permissionMessage = can.loaded ? missingPermissionMessage(needed, can) : null;
	const hasOnline = nodes.options.some((n) => n.status === "online");

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		if (!target || nodeId === "") return;
		const values = {
			engine,
			version: shownVersion,
			name: shownName,
			size,
			environmentId: "pending",
			nodeId,
			advanced: false,
			databaseName: "",
			username: "",
			volumeGiB: "",
			memoryMiB: "",
		};
		const found = validateCreateDatabase(values);
		if (found.name || found.version) {
			setErrors({ name: found.name, version: found.version });
			if (found.name) nameRef.current?.focus();
			return;
		}
		setErrors({});
		setWorking(true);
		try {
			const ids = await prepare(target);
			const db = await create.mutateAsync(
				toCreateBody({ ...values, environmentId: ids.environmentId }),
			);
			void queryClient.invalidateQueries(trpc.database.pathFilter());
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			toast.success(`${ENGINE_LABEL[db.engine]} ${db.version} is starting`, {
				description: db.name,
			});
			setCreated({
				id: db.id,
				name: db.name,
				engine: db.engine,
				version: db.version,
				deployError: db.deployError,
			});
			window.scrollTo({ top: 0 });
		} catch (error) {
			const message = error instanceof Error ? error.message : apiError(error).message;
			const fields = apiFieldErrors(apiError(error), "name");
			setErrors(Object.keys(fields).length > 0 ? fields : { "": message });
		} finally {
			setWorking(false);
		}
	}

	if (created) return <DatabaseCreated created={created} />;

	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
			<PageHeader
				title="Create a database"
				description="Pick an engine and create it. We generate a strong password and keep it safe for you."
				actions={
					<Button asChild variant="ghost">
						<Link to="/new">Other ways to start</Link>
					</Button>
				}
			/>
			<form
				onSubmit={(e) => void onSubmit(e)}
				noValidate
				className="flex flex-col gap-8"
				aria-label="Create a database"
			>
				<WhereLine
					target={target}
					onTarget={setTarget}
					nodes={nodes}
					nodeId={nodeId}
					onNodeId={setNodeId}
					preselect={{ projectId: params.get("project"), environmentId: params.get("env") }}
					disabled={working}
				/>
				{!nodes.loading && !hasOnline ? (
					<p role="alert" className="flex items-start gap-2 text-[13px] text-warn">
						<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
						<span>
							No server is connected, so there is nowhere to run a database.{" "}
							<Link to="/nodes?add=1" className="underline underline-offset-4">
								Connect a server
							</Link>
						</span>
					</p>
				) : null}

				<section aria-labelledby="engine-heading" className="flex flex-col gap-4 border-t pt-8">
					<h2 id="engine-heading" className="text-[15px] font-medium tracking-tight text-fg">
						Engine
					</h2>
					<RadioPrimitive.Root
						aria-labelledby="engine-heading"
						value={engine}
						disabled={working}
						onValueChange={(next) => {
							setEngine(next as EngineId);
							setVersion(null);
						}}
						className="grid gap-3 sm:grid-cols-2"
					>
						{DATABASE_ENGINES.map((id) => (
							<RadioPrimitive.Item
								key={id}
								value={id}
								className={cn(
									"flex items-start gap-3 rounded-xl border bg-surface-1 p-4 text-left transition-colors focus-ring",
									"hover:border-white/25 disabled:opacity-50",
									"data-[state=checked]:border-accent-line data-[state=checked]:bg-accent-soft",
									"data-[state=unchecked]:border-line-strong",
								)}
							>
								<EngineMark engine={id} />
								<span className="min-w-0">
									<span className="block text-[14px] font-medium text-fg">{ENGINE_LABEL[id]}</span>
									<span className="mt-0.5 block text-[13px] leading-snug text-muted">
										{ENGINE_BLURB[id]}
									</span>
								</span>
							</RadioPrimitive.Item>
						))}
					</RadioPrimitive.Root>
				</section>

				<section aria-labelledby="details-heading" className="flex flex-col gap-5 border-t pt-8">
					<h2 id="details-heading" className="text-[15px] font-medium tracking-tight text-fg">
						Name and version
					</h2>
					<Field
						label="Name"
						required
						error={errors.name ?? null}
						helper="Your apps in the same project reach the database by this name."
						className="max-w-sm"
					>
						<Input
							ref={nameRef}
							mono
							value={shownName}
							disabled={working}
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							onChange={(e) => setName(e.target.value)}
						/>
					</Field>
					<div className="flex flex-col gap-2">
						<p className="flex flex-wrap items-center gap-x-2 text-[13px] text-fg">
							<span>
								{ENGINE_LABEL[engine]} {shownVersion || "..."}
							</span>
							{shownVersion !== "" && shownVersion === info?.defaultVersion ? (
								<span className="text-muted">(recommended)</span>
							) : null}
							<Button
								variant="link"
								size="sm"
								aria-expanded={changingVersion}
								disabled={working || !info}
								onClick={() => setChangingVersion((v) => !v)}
							>
								Change
							</Button>
						</p>
						{changingVersion ? (
							<div className="max-w-[12rem]">
								<label htmlFor="db-version" className="sr-only">
									Version
								</label>
								<Select
									id="db-version"
									value={shownVersion}
									disabled={working}
									options={(info?.versions ?? []).map((v) => ({
										value: v.version,
										label: v.version,
										hint: v.version === info?.defaultVersion ? "recommended" : undefined,
									}))}
									onValueChange={setVersion}
								/>
							</div>
						) : null}
						{catalog.isPending ? <Skeleton className="h-4 w-40" /> : null}
					</div>
				</section>

				<section aria-labelledby="size-heading" className="flex flex-col gap-4 border-t pt-8">
					<h2 id="size-heading" className="text-[15px] font-medium tracking-tight text-fg">
						Size
					</h2>
					<RadioPrimitive.Root
						aria-labelledby="size-heading"
						value={size}
						disabled={working}
						onValueChange={(next) => setSize(next as SizeId)}
						className="grid gap-3 sm:grid-cols-3"
					>
						{(Object.entries(SIZES) as [SizeId, (typeof SIZES)[SizeId]][]).map(([id, s]) => (
							<RadioPrimitive.Item
								key={id}
								value={id}
								className={cn(
									"flex flex-col gap-1 rounded-xl border bg-surface-1 p-4 text-left transition-colors focus-ring",
									"hover:border-white/25 disabled:opacity-50",
									"data-[state=checked]:border-accent-line data-[state=checked]:bg-accent-soft",
									"data-[state=unchecked]:border-line-strong",
								)}
							>
								<span className="text-[14px] font-medium text-fg">{s.label}</span>
								<span className="text-[13px] leading-snug text-muted">{SIZE_BLURB[id]}</span>
								<span className="num mt-1 text-xs text-faint">
									{s.volumeGiB} GiB disk, {formatMemory(sizeMemoryMiB(engine, id))} memory
								</span>
							</RadioPrimitive.Item>
						))}
					</RadioPrimitive.Root>
				</section>

				<div className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-3 border-t bg-bg/90 px-4 py-4 backdrop-blur sm:-mx-6 sm:px-6">
					{permissionMessage ? (
						<p role="alert" className="flex items-start gap-2 text-[13px] text-warn">
							<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
							{permissionMessage}
						</p>
					) : null}
					{errors[""] ? (
						<p role="alert" className="flex items-start gap-2 text-[13px] text-danger">
							<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
							{errors[""]}
						</p>
					) : null}
					<div>
						<Button
							type="submit"
							variant="primary"
							size="lg"
							loading={working}
							loadingLabel="Creating"
							disabled={!target || nodeId === "" || permissionMessage !== null}
						>
							Create database
						</Button>
					</div>
				</div>
			</form>
		</div>
	);
}
