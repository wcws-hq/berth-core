import { Lock, Warning, WarningCircle } from "@phosphor-icons/react";
import { type ReactNode, useMemo } from "react";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import {
	CHANGE_LABEL,
	CHANGE_TONE,
	type ComposeIssue,
	countChanges,
	diffStats,
	lineDiff,
	missingVariables,
	type StackDiff,
	splitIssues,
} from "./compose-model";
import { diffHunks, joinNames, secretChangeSentences } from "./stack-model";

function IssueList({ issues, tone }: { issues: readonly ComposeIssue[]; tone: "danger" | "warn" }) {
	const Icon = tone === "danger" ? WarningCircle : Warning;
	return (
		<ul className="divide-y divide-line-faint rounded-lg border">
			{issues.map((issue) => (
				<li
					key={`${issue.service ?? ""}:${issue.construct}:${issue.reason}`}
					className="flex items-start gap-2.5 px-3 py-2 text-[13px]"
				>
					<Icon
						aria-hidden
						weight="fill"
						className={cn(
							"mt-0.5 size-4 shrink-0",
							tone === "danger" ? "text-danger" : "text-warn",
						)}
					/>
					<div className="min-w-0">
						<p className="num break-all text-fg">
							{issue.service ? `${issue.service}: ` : ""}
							{issue.construct}
						</p>
						<p className="mt-0.5 text-muted">{issue.reason}</p>
					</div>
				</li>
			))}
		</ul>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section aria-label={title} className="flex flex-col gap-2">
			<h4 className="eyebrow">{title}</h4>
			{children}
		</section>
	);
}

const LINE_CLASS = {
	same: "text-muted",
	add: "bg-success-soft text-success",
	remove: "bg-danger-soft text-danger",
} as const;
const LINE_MARK = { same: " ", add: "+", remove: "-" } as const;

function LineDiff({ before, after }: { before: string; after: string }) {
	const lines = useMemo(() => lineDiff(before, after), [before, after]);
	if (lines === null) {
		return (
			<p className="text-[13px] text-muted">
				The files are too large to compare line by line here. The list of changes above still
				applies.
			</p>
		);
	}
	const stats = diffStats(lines);
	if (stats.added + stats.removed === 0) {
		return <p className="text-[13px] text-muted">The file text is the same.</p>;
	}
	return (
		<div className="flex flex-col gap-2">
			<p className="text-xs text-muted">
				<span className="text-success">+{stats.added}</span>{" "}
				<span className="text-danger">-{stats.removed}</span> lines
			</p>
			<section
				aria-label="Line differences"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
				tabIndex={0}
				className="max-h-80 overflow-auto rounded-lg border bg-black/40 py-1 focus-ring"
			>
				{diffHunks(lines).map((row) =>
					row.kind === "gap" ? (
						<div key={row.id} className="num px-3 py-0.5 text-xs text-faint">
							{row.hidden} unchanged {row.hidden === 1 ? "line" : "lines"}
						</div>
					) : (
						<div
							key={row.id}
							className={cn(
								"num flex gap-2 px-3 text-xs leading-5 whitespace-pre",
								LINE_CLASS[row.kind],
							)}
						>
							<span aria-hidden className="select-none">
								{LINE_MARK[row.kind]}
							</span>
							<span className="sr-only">
								{row.kind === "add" ? "Added: " : row.kind === "remove" ? "Removed: " : ""}
							</span>
							<span>{row.text}</span>
						</div>
					),
				)}
			</section>
		</div>
	);
}

/**
 * What applying the edit would do: the services, the secrets, every problem the file has, the variables
 * it needs, and the text that changes. Names only; no secret value is ever part of a diff.
 */
export function StackChangeView({ diff }: { diff: StackDiff }) {
	const { errors, warnings } = splitIssues(diff.issues);
	const counts = countChanges(diff.changes);
	const secrets = secretChangeSentences(diff.secrets);
	const missing = missingVariables(diff.envRefs);
	const visible = diff.changes.filter((c) => c.kind !== "unchanged");

	return (
		<div className="flex flex-col gap-5">
			{errors.length > 0 ? (
				<Section title={`Errors (${errors.length})`}>
					<IssueList issues={errors} tone="danger" />
				</Section>
			) : null}
			{diff.nameConflicts.length > 0 ? (
				<p role="alert" className="flex items-start gap-2 text-[13px] text-danger">
					<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
					<span>
						Already used by other services in this environment: {joinNames(diff.nameConflicts)}.
					</span>
				</p>
			) : null}

			<Section title="Services">
				<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
					{(["create", "update", "remove", "unchanged"] as const).map((kind) => (
						<Badge key={kind} tone={CHANGE_TONE[kind]} size="sm">
							{counts[kind]} {CHANGE_LABEL[kind].toLowerCase()}
						</Badge>
					))}
				</div>
				{visible.length === 0 ? (
					<p className="text-[13px] text-muted">No service is added, changed or dropped.</p>
				) : (
					<ul className="divide-y divide-line-faint rounded-lg border">
						{visible.map((c) => (
							<li key={c.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
								<Badge tone={CHANGE_TONE[c.kind]} size="sm">
									{CHANGE_LABEL[c.kind]}
								</Badge>
								<span className="num text-[13px] font-medium text-fg">{c.name}</span>
								{c.kind === "update" && (c.changedKeys?.length ?? 0) > 0 ? (
									<span className="num text-xs text-muted">{c.changedKeys?.join(", ")}</span>
								) : null}
							</li>
						))}
					</ul>
				)}
			</Section>

			{secrets.length > 0 ? (
				<Section title="Secrets">
					<ul className="flex flex-col gap-1.5 text-[13px] text-muted">
						{secrets.map((line) => (
							<li key={line} className="flex items-start gap-2">
								<Lock aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
								<span>{line}</span>
							</li>
						))}
					</ul>
				</Section>
			) : null}

			{missing.length > 0 ? (
				<Section title="Variables without a value">
					<p className="text-[13px] text-muted">
						The file refers to these variables, but the stack environment does not define them and
						they have no default:{" "}
						<span className="num text-fg">{missing.map((m) => m.name).join(", ")}</span>.
					</p>
				</Section>
			) : null}

			{warnings.length > 0 ? (
				<Section title={`Warnings (${warnings.length})`}>
					<IssueList issues={warnings} tone="warn" />
				</Section>
			) : null}

			<Section title="File">
				<LineDiff before={diff.previousYaml} after={diff.yaml} />
			</Section>
		</div>
	);
}
