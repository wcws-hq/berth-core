import { CheckCircle, Warning, WarningCircle } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { Panel, PanelBody, PanelHeader } from "@/ui/panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import {
	type ComposeIssue,
	type ComposePreview,
	creationBlockers,
	issuesByService,
	serviceFacts,
	splitIssues,
	summarizePreview,
} from "./compose-model";

function Stat({ label, value, tone }: { label: string; value: number; tone?: "danger" | "warn" }) {
	return (
		<div className="flex flex-col gap-0.5">
			<dt className="text-xs text-muted">{label}</dt>
			<dd
				className={cn(
					"num text-lg font-semibold text-fg",
					tone === "danger" && value > 0 && "text-danger",
					tone === "warn" && value > 0 && "text-warn",
				)}
			>
				{value}
			</dd>
		</div>
	);
}

function IssueList({ issues, tone }: { issues: readonly ComposeIssue[]; tone: "danger" | "warn" }) {
	const grouped = issuesByService(issues);
	return (
		<ul className="divide-y divide-line-faint">
			{[...grouped].flatMap(([service, items]) =>
				items.map((issue) => (
					<li
						key={`${service}:${issue.construct}:${issue.reason}`}
						className="flex items-start gap-2.5 px-4 py-2.5 text-[13px]"
					>
						{tone === "danger" ? (
							<WarningCircle
								aria-hidden
								weight="fill"
								className="mt-0.5 size-4 shrink-0 text-danger"
							/>
						) : (
							<Warning aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0 text-warn" />
						)}
						<div className="min-w-0">
							<p className="num break-all text-fg">{issue.construct}</p>
							<p className="mt-0.5 text-muted">{issue.reason}</p>
						</div>
					</li>
				)),
			)}
		</ul>
	);
}

function Section({
	title,
	description,
	children,
}: {
	title: string;
	description?: string;
	children: ReactNode;
}) {
	return (
		<Panel>
			<PanelHeader title={title} description={description} />
			{children}
		</Panel>
	);
}

/**
 * Step two: exactly what will be created. Nothing here is a guess: it is the server's own conversion of the
 * file, with every construct that was blocked or ignored listed, and the names of the secrets it will create.
 */
export function ComposePreviewView({ preview }: { preview: ComposePreview }) {
	const summary = summarizePreview(preview);
	const { errors, warnings } = splitIssues(preview.issues);
	const blockers = creationBlockers(preview);
	const refs = preview.envRefs;

	return (
		<div className="flex flex-col gap-5">
			<div
				role="status"
				className={cn(
					"flex items-start gap-3 rounded-lg border px-4 py-3",
					summary.creatable
						? "border-accent-line bg-accent-soft/40"
						: "border-danger/40 bg-danger-soft/40",
				)}
			>
				{summary.creatable ? (
					<CheckCircle aria-hidden weight="fill" className="mt-0.5 size-5 shrink-0 text-accent" />
				) : (
					<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-5 shrink-0 text-danger" />
				)}
				<div className="min-w-0">
					<p className="text-[13px] font-medium text-fg">
						{summary.creatable
							? `Ready to create ${summary.services} ${summary.services === 1 ? "service" : "services"}`
							: "This stack cannot be created yet"}
					</p>
					<p className="mt-0.5 text-xs text-muted">
						{summary.creatable
							? "Services are created in one step and deployed in dependency order."
							: "Fix what is listed below, then preview again."}
					</p>
				</div>
				<dl className="ml-auto hidden gap-6 sm:flex">
					<Stat label="Services" value={summary.services} />
					<Stat label="Secrets" value={summary.secrets} />
					<Stat label="Warnings" value={summary.warnings} tone="warn" />
					<Stat label="Blocked" value={summary.errors} tone="danger" />
				</dl>
			</div>

			{blockers.length > 0 ? (
				<Section title="Cannot create">
					<ul className="divide-y divide-line-faint">
						{blockers.map((b) => (
							<li key={b} className="px-4 py-2.5 text-[13px] text-fg">
								{b}
							</li>
						))}
					</ul>
				</Section>
			) : null}

			{errors.length > 0 ? (
				<Section
					title={`Blocked constructs (${errors.length})`}
					description="These would widen what a container can reach or cannot be run faithfully, so the stack is not created."
				>
					<IssueList issues={errors} tone="danger" />
				</Section>
			) : null}

			{warnings.length > 0 ? (
				<Section
					title={`Warnings (${warnings.length})`}
					description="Ignored or changed on purpose; the platform applies its own setting."
				>
					<IssueList issues={warnings} tone="warn" />
				</Section>
			) : null}

			{preview.services.length > 0 ? (
				<Section
					title="Services in deployment order"
					description="Each service starts after the ones it depends on."
				>
					<Table containerClassName="rounded-none border-0">
						<TableHeader>
							<TableRow>
								<TableHead>Service</TableHead>
								<TableHead>Source</TableHead>
								<TableHead>Ports</TableHead>
								<TableHead>Volumes</TableHead>
								<TableHead>Health</TableHead>
								<TableHead>After</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{preview.services.map((s, i) => {
								const f = serviceFacts(s);
								return (
									<TableRow key={s.name}>
										<TableCell>
											<span className="num mr-2 text-faint">{i + 1}</span>
											<span className="num font-medium text-fg">{f.name}</span>
											{f.name !== f.composeName ? (
												<span className="ml-1.5 text-xs text-faint">({f.composeName})</span>
											) : null}
										</TableCell>
										<TableCell>
											<div className="flex items-center gap-2">
												<Badge tone={f.built ? "info" : "neutral"} size="sm">
													{f.built ? "build" : "image"}
												</Badge>
												<span className="num break-all text-muted">{f.origin}</span>
											</div>
										</TableCell>
										<TableCell className="num text-muted">{f.ports}</TableCell>
										<TableCell className="num text-muted">{f.volumes}</TableCell>
										<TableCell className="text-muted">{f.health}</TableCell>
										<TableCell className="num text-muted">
											{f.dependsOn.length > 0 ? f.dependsOn.join(", ") : "none"}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				</Section>
			) : null}

			{refs.length > 0 ? (
				<Section
					title="Variables"
					description="${VAR} references found in the file and what the stack environment provides."
				>
					<Table containerClassName="rounded-none border-0">
						<TableHeader>
							<TableRow>
								<TableHead>Variable</TableHead>
								<TableHead>Used by</TableHead>
								<TableHead>State</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{refs.map((r) => (
								<TableRow key={r.name}>
									<TableCell className="num text-fg">{r.name}</TableCell>
									<TableCell className="num text-muted">{r.services.join(", ")}</TableCell>
									<TableCell>
										<div className="flex flex-wrap gap-1.5">
											{r.defined ? (
												<Badge tone="success" size="sm">
													set
												</Badge>
											) : r.hasDefault ? (
												<Badge tone="neutral" size="sm">
													uses its default
												</Badge>
											) : (
												<Badge tone={r.required ? "danger" : "warn"} size="sm">
													{r.required ? "required, not set" : "not set, empty"}
												</Badge>
											)}
											{r.secret ? (
												<Badge tone="info" size="sm">
													stored as secret
												</Badge>
											) : null}
										</div>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</Section>
			) : null}

			{preview.secretNames.length > 0 ? (
				<Section
					title="Environment secrets that will be created"
					description="Values come from the stack environment. They are encrypted and never shown again."
				>
					<PanelBody className="flex flex-wrap gap-2">
						{preview.secretNames.map((n) => (
							<Badge key={n} tone="neutral" mono>
								{n}
							</Badge>
						))}
					</PanelBody>
				</Section>
			) : null}

			{preview.notes.length > 0 ? (
				<Section title="Notes">
					<ul className="divide-y divide-line-faint">
						{preview.notes.map((n) => (
							<li key={n} className="px-4 py-2 text-xs text-muted">
								{n}
							</li>
						))}
					</ul>
				</Section>
			) : null}
		</div>
	);
}
