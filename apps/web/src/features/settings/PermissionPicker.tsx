import type { Permission } from "@wcws/shared";
import { groupPermissions, togglePermission, toggleResource } from "@/features/org/permissions";
import { cn } from "@/lib/cn";
import { Checkbox } from "@/ui/checkbox";

export interface PermissionPickerProps {
	value: ReadonlySet<Permission>;
	/** Omit for a read-only matrix (built-in roles). */
	onChange?: (next: Set<Permission>) => void;
	/** Permissions that may be added. Defaults to everything; pass the caller's own set for roles and API keys. */
	available?: ReadonlySet<Permission>;
	disabled?: boolean;
	className?: string;
}

/**
 * Permissions grouped by resource, one row each. Editable rows toggle per action or for the whole
 * resource; permissions the caller does not hold are shown but cannot be added.
 */
export function PermissionPicker({
	value,
	onChange,
	available,
	disabled,
	className,
}: PermissionPickerProps) {
	const groups = groupPermissions(value);
	const editable = onChange !== undefined && !disabled;
	const allowed = (p: Permission) => available === undefined || available.has(p);
	const allowedSet =
		available ?? new Set(groups.flatMap((g) => g.actions.map((a) => a.permission)));

	return (
		<ul className={cn("divide-y divide-line-faint rounded-lg border", className)}>
			{groups.map((g) => (
				<li
					key={g.resource}
					className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:gap-4"
				>
					<div className="flex items-center gap-2.5 sm:w-48 sm:shrink-0">
						{onChange ? (
							<Checkbox
								aria-label={`All ${g.label} permissions`}
								checked={g.state === "all" ? true : g.state === "some" ? "indeterminate" : false}
								disabled={!editable || !g.actions.some((a) => allowed(a.permission))}
								onCheckedChange={() => onChange(toggleResource(value, g.resource, allowedSet))}
							/>
						) : null}
						<span
							className={cn(
								"text-[13px]",
								g.state === "none" ? "text-muted" : "font-medium text-fg",
							)}
						>
							{g.label}
						</span>
					</div>
					<div className="flex flex-wrap gap-1.5">
						{g.actions.map((a) => {
							const base =
								"num inline-flex h-6 items-center rounded-md border px-2 text-[11px] transition-colors";
							const tone = a.granted
								? "border-accent-line bg-accent-soft text-accent"
								: "border-line text-faint";
							if (!onChange) {
								return (
									<span
										key={a.permission}
										className={cn(base, tone)}
										title={a.granted ? "Granted" : "Not granted"}
									>
										<span className="sr-only">{a.granted ? "Granted: " : "Not granted: "}</span>
										{a.action}
									</span>
								);
							}
							const blocked = !allowed(a.permission) && !a.granted;
							return (
								<button
									key={a.permission}
									type="button"
									aria-pressed={a.granted}
									aria-label={`${g.label} ${a.action}`}
									disabled={!editable || blocked}
									title={blocked ? "You do not hold this permission" : undefined}
									onClick={() => onChange(togglePermission(value, a.permission))}
									className={cn(
										base,
										tone,
										"focus-ring disabled:cursor-not-allowed disabled:opacity-40",
										!a.granted &&
											!blocked &&
											editable &&
											"hover:border-line-strong hover:text-muted",
									)}
								>
									{a.action}
								</button>
							);
						})}
					</div>
				</li>
			))}
		</ul>
	);
}
