import { ENGINE_LABEL } from "@/features/databases/database-model";
import { Field } from "@/ui/field";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { useBackupDatabases, useBackupServices, useServiceVolumes } from "./use-backup-options";
import type { BackupKind, Subject } from "./volume-backup-model";

export interface BackupSubjectErrors {
	serviceId?: string | undefined;
	volumeName?: string | undefined;
}

const KIND_OPTIONS = [
	{ value: "database", label: "Database", hint: "A dump of one database" },
	{ value: "volume", label: "Volume", hint: "The files of one service volume" },
] as const;

/**
 * What a backup is about: a database, or one volume of a service. Anything the caller fixes (the page of one
 * service, a schedule being edited) is not asked for again.
 */
export function BackupSubjectFields({
	value,
	onChange,
	fixed,
	disabled,
	errors,
}: {
	value: Subject;
	onChange: (next: Subject) => void;
	fixed: { kind?: BackupKind; serviceId?: string; volumeName?: string };
	disabled: boolean;
	errors: BackupSubjectErrors;
}) {
	const databases = useBackupDatabases();
	const services = useBackupServices();
	const volumes = useServiceVolumes(value.kind === "volume" ? value.serviceId : "");
	const set = (patch: Partial<Subject>) => onChange({ ...value, ...patch });

	return (
		<>
			{fixed.kind === undefined ? (
				<Field label="Back up" required>
					<Select
						value={value.kind}
						disabled={disabled}
						options={KIND_OPTIONS}
						onValueChange={(kind) =>
							set({
								kind: kind === "volume" ? "volume" : "database",
								serviceId: "",
								volumeName: "",
							})
						}
					/>
				</Field>
			) : null}
			{value.kind === "database" && fixed.serviceId === undefined ? (
				<Field label="Database" required error={errors.serviceId ?? null}>
					{databases.isPending ? (
						<Skeleton className="h-8 w-full" />
					) : (
						<Select
							placeholder={
								databases.items.length === 0 ? "No databases to back up" : "Select a database"
							}
							disabled={disabled || databases.items.length === 0}
							value={value.serviceId}
							options={databases.items.map((d) => ({
								value: d.id,
								label: d.name,
								hint: `${ENGINE_LABEL[d.engine]} ${d.version}`,
							}))}
							onValueChange={(serviceId) => set({ serviceId })}
						/>
					)}
				</Field>
			) : null}
			{value.kind === "volume" && fixed.serviceId === undefined ? (
				<Field label="Service" required error={errors.serviceId ?? null}>
					{services.isPending ? (
						<Skeleton className="h-8 w-full" />
					) : (
						<Select
							placeholder={services.items.length === 0 ? "No services yet" : "Select a service"}
							disabled={disabled || services.items.length === 0}
							value={value.serviceId}
							options={services.items.map((s) => ({
								value: s.id,
								label: s.name,
								hint: `${s.projectName} / ${s.environmentName}`,
							}))}
							onValueChange={(serviceId) => set({ serviceId, volumeName: "" })}
						/>
					)}
				</Field>
			) : null}
			{value.kind === "volume" && fixed.volumeName === undefined ? (
				<Field
					label="Volume"
					required
					error={errors.volumeName ?? null}
					helper={
						value.serviceId !== "" && !volumes.isPending && volumes.volumes.length === 0
							? "This service has no volumes. Add one in its configuration first."
							: undefined
					}
				>
					{volumes.isPending ? (
						<Skeleton className="h-8 w-full" />
					) : (
						<Select
							placeholder={value.serviceId === "" ? "Choose a service first" : "Select a volume"}
							disabled={disabled || value.serviceId === "" || volumes.volumes.length === 0}
							value={value.volumeName}
							options={volumes.volumes.map((v) => ({
								value: v.name,
								label: v.name,
								hint: v.mountPath,
							}))}
							onValueChange={(volumeName) => set({ volumeName })}
						/>
					)}
				</Field>
			) : null}
		</>
	);
}
