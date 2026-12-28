import { cn } from "@/lib/cn";
import type { BackupKind } from "./volume-backup-model";

const OPTIONS: readonly { value: BackupKind | "all"; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "database", label: "Databases" },
	{ value: "volume", label: "Volumes" },
];

/** A three-way switch between database backups, volume backups and everything. */
export function KindFilter({
	value,
	onChange,
}: {
	value: BackupKind | "all";
	onChange: (next: BackupKind | "all") => void;
}) {
	return (
		<fieldset className="inline-flex items-center gap-0.5 rounded-md border border-line-strong p-0.5">
			<legend className="sr-only">Kind of backup</legend>
			{OPTIONS.map((o) => (
				<button
					key={o.value}
					type="button"
					aria-pressed={value === o.value}
					onClick={() => onChange(o.value)}
					className={cn(
						"h-6 rounded-sm px-2.5 text-xs font-medium text-muted transition-colors hover:text-fg focus-ring",
						value === o.value && "bg-white/[0.08] text-fg",
					)}
				>
					{o.label}
				</button>
			))}
		</fieldset>
	);
}
