import { Plus, Trash, WarningCircle } from "@phosphor-icons/react";
import type { DatabaseEngine, DnsFixResult } from "@wcws/shared";
import { createContext, type ReactNode, use, useId } from "react";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Switch } from "@/ui/switch";
import { errorsOnly, type FieldIssue, type IssueMap, issuesAt } from "./issues";
import type { NodeOptionsState } from "./nodes";

/** Issues for the current form, keyed by field path. Sections never filter or format them themselves. */
const IssuesContext = createContext<IssueMap>({});
export const IssuesProvider = IssuesContext;
export const useIssues = (): IssueMap => use(IssuesContext);

export interface EditorEnv {
	environmentId: string;
	nodes: NodeOptionsState;
	/** Hides every control that would write; the sections stay readable. */
	readOnly: boolean;
	canCreateSecret: boolean;
	/** The service's name, shown in the names of the secrets the sections create for it. */
	serviceName: string;
	/** The saved service being edited; absent while a service is being created. Enables checks that need one. */
	serviceId?: string;
	/** Databases the guided flow will create together with this service, so a link to one is not "not found". */
	pendingDatabases?: readonly { name: string; engine: DatabaseEngine }[];
	/** Set once the user picks the www redirect by hand, so the domain field stops suggesting one. */
	wwwTouched?: { current: boolean };
	/** What Berth did about the DNS records of the domains when the service was last saved. */
	dnsNotes?: readonly DnsFixResult[];
}

const EditorContext = createContext<EditorEnv | null>(null);
export const EditorProvider = EditorContext;
export function useEditor(): EditorEnv {
	const ctx = use(EditorContext);
	if (!ctx) throw new Error("useEditor needs an EditorProvider");
	return ctx;
}

function IssueLines({ issues, className }: { issues: readonly FieldIssue[]; className?: string }) {
	if (issues.length === 0) return null;
	return (
		<ul className={cn("flex flex-col gap-1", className)}>
			{issues.map((i) => (
				<li
					key={`${i.severity}:${i.message}`}
					role={i.severity === "error" ? "alert" : undefined}
					className={cn(
						"flex items-start gap-1.5 text-xs",
						i.severity === "error" ? "text-danger" : "text-warn",
					)}
				>
					<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
					<span>{i.message}</span>
				</li>
			))}
		</ul>
	);
}

/** Issue lines for one path, for rows and composite controls that are not a single Field. */
export function PathIssues({ path, className }: { path: string; className?: string }) {
	return <IssueLines issues={issuesAt(useIssues(), path)} className={className} />;
}

export interface SpecFieldProps {
	path: string;
	label: ReactNode;
	helper?: ReactNode;
	required?: boolean;
	hideLabel?: boolean;
	className?: string;
	children: ReactNode;
}

/** A `Field` whose error and warning come from the issue map at `path`. */
export function SpecField({ path, helper, children, ...rest }: SpecFieldProps) {
	const issues = issuesAt(useIssues(), path);
	const error = errorsOnly(issues)[0]?.message ?? null;
	const warning = issues.find((i) => i.severity === "warn");
	return (
		<Field
			{...rest}
			error={error}
			helper={
				warning ? (
					<span className="flex items-start gap-1.5 text-warn">
						<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
						<span>{warning.message}</span>
					</span>
				) : (
					helper
				)
			}
		>
			{children}
		</Field>
	);
}

export function SectionHeading({
	title,
	description,
	aside,
}: {
	title: string;
	description?: ReactNode;
	aside?: ReactNode;
}) {
	return (
		<div className="flex items-start justify-between gap-4">
			<div className="min-w-0">
				<h2 className="text-[15px] font-medium tracking-tight text-fg">{title}</h2>
				{description ? (
					<p className="mt-1 max-w-[62ch] text-[13px] leading-relaxed text-muted">{description}</p>
				) : null}
			</div>
			{aside}
		</div>
	);
}

export function AddRowButton({
	onClick,
	children,
	disabled,
}: {
	onClick: () => void;
	children: ReactNode;
	disabled?: boolean;
}) {
	return (
		<Button
			variant="outline"
			size="sm"
			onClick={onClick}
			disabled={disabled}
			leadingIcon={<Plus className="size-3.5" />}
			className="self-start"
		>
			{children}
		</Button>
	);
}

export function RemoveRowButton({
	label,
	onClick,
	disabled,
}: {
	label: string;
	onClick: () => void;
	disabled?: boolean;
}) {
	return (
		<IconButton
			label={label}
			icon={<Trash />}
			size="sm"
			onClick={onClick}
			disabled={disabled}
			className="hover:text-danger"
		/>
	);
}

/** Muted note for sections with nothing configured yet; says what the section is for. */
export function EmptyHint({ children }: { children: ReactNode }) {
	return (
		<p className="rounded-lg border border-dashed border-line-strong px-4 py-5 text-[13px] text-muted">
			{children}
		</p>
	);
}

/** A switch with its label and explanation on the left; the whole row names the control. */
export function ToggleRow({
	label,
	description,
	checked,
	disabled,
	onCheckedChange,
}: {
	label: string;
	description?: ReactNode;
	checked: boolean;
	disabled?: boolean;
	onCheckedChange: (next: boolean) => void;
}) {
	const id = useId();
	return (
		<div className="flex items-start justify-between gap-6">
			<div className="min-w-0">
				<label htmlFor={id} className="text-[13px] font-medium text-fg">
					{label}
				</label>
				{description ? <p className="mt-0.5 text-xs text-muted">{description}</p> : null}
			</div>
			<Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
		</div>
	);
}
