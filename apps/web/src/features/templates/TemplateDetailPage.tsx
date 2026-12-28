import { ArrowLeft, ArrowUpRight, LockKey, RocketLaunch } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { DeployDialog } from "./DeployDialog";
import { TemplateLogo } from "./TemplateLogo";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<section className="flex flex-col gap-3">
			<h2 className="text-[14px] font-medium tracking-tight text-fg">{title}</h2>
			{children}
		</section>
	);
}

function DetailSkeleton() {
	return (
		<div className="flex flex-col gap-6" aria-busy="true">
			<Skeleton className="h-4 w-32" />
			<div className="flex items-center gap-4">
				<Skeleton className="size-14" />
				<div className="flex flex-col gap-2">
					<Skeleton className="h-6 w-48" />
					<Skeleton className="h-4 w-80" />
				</div>
			</div>
			<Skeleton className="h-48 w-full" />
		</div>
	);
}

function Detail({ templateId }: { templateId: string }) {
	const trpc = useTRPC();
	const can = useCan();
	const [deploying, setDeploying] = useState(false);
	const query = useQuery(trpc.template.get.queryOptions({ id: templateId }));

	if (query.isPending) return <DetailSkeleton />;
	if (query.isError) {
		const missing =
			query.error instanceof TRPCClientError && query.error.data?.code === "NOT_FOUND";
		return missing ? (
			<EmptyState
				icon={ArrowLeft}
				title="That template does not exist"
				description="It may have been removed from the catalog in this build."
				actions={
					<Button asChild variant="outline">
						<Link to="/templates">Back to templates</Link>
					</Button>
				}
			/>
		) : (
			<ErrorState
				title="Could not load this template"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}

	const t = query.data;
	const canDeploy = can("template:deploy") && can("service:create") && can("secret:create");
	const links = Object.entries(t.links);
	return (
		<div className="flex flex-col gap-8">
			<div className="flex flex-col gap-5 border-b pb-6">
				<Link
					to="/templates"
					className="inline-flex w-fit items-center gap-1.5 rounded text-[13px] text-muted transition-colors hover:text-fg focus-ring"
				>
					<ArrowLeft aria-hidden className="size-3.5" />
					All templates
				</Link>
				<div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
					<div className="flex min-w-0 items-center gap-4">
						<TemplateLogo name={t.name} logo={t.logo} size="lg" />
						<div className="min-w-0">
							<h1 className="flex items-baseline gap-3 text-[1.625rem] leading-tight font-semibold tracking-tight text-fg">
								{t.name}
								<span className="num text-sm font-normal text-faint">{t.version}</span>
							</h1>
							<p className="mt-1.5 max-w-[62ch] text-[13px] text-muted">{t.description}</p>
						</div>
					</div>
					<div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
						<Button
							variant="primary"
							disabled={!canDeploy}
							leadingIcon={<RocketLaunch className="size-4" />}
							onClick={() => setDeploying(true)}
						>
							Deploy
						</Button>
						{canDeploy ? null : (
							<span className="text-xs text-faint">
								Needs permission to create services and secrets.
							</span>
						)}
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{t.tags.map((tag) => (
						<Link key={tag} to={`/templates?tag=${encodeURIComponent(tag)}`}>
							<Badge>{tag}</Badge>
						</Link>
					))}
				</div>
			</div>

			<Section title={`Services (${t.services.length})`}>
				<Table aria-label="Services this template creates">
					<TableHeader>
						<TableRow>
							<TableHead>Service</TableHead>
							<TableHead>Image</TableHead>
							<TableHead>Ports</TableHead>
							<TableHead>Volumes</TableHead>
							<TableHead>Starts after</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{t.services.map((s) => (
							<TableRow key={s.name}>
								<TableCell className="font-medium">
									<span className="inline-flex items-center gap-2">
										{s.name}
										{s.public ? (
											<Badge tone="accent" size="sm">
												public
											</Badge>
										) : null}
									</span>
								</TableCell>
								<TableCell mono className="max-w-[18rem] truncate text-muted" title={s.image}>
									{s.image}
								</TableCell>
								<TableCell mono className="text-muted">
									{s.ports.length > 0 ? s.ports.join(", ") : "none"}
								</TableCell>
								<TableCell mono className="text-muted">
									{s.volumes.length > 0 ? s.volumes.join(", ") : "none"}
								</TableCell>
								<TableCell mono className="text-muted">
									{s.dependsOn.length > 0 ? s.dependsOn.join(", ") : "nothing"}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</Section>

			<div className="grid gap-8 lg:grid-cols-2">
				<Section title="Domains">
					{t.domainSlots.length === 0 ? (
						<p className="text-[13px] text-muted">
							This template does not publish a hostname. Its services are only reachable inside the
							environment.
						</p>
					) : (
						<>
							<ul className="divide-y divide-line-faint rounded-lg border">
								{t.domainSlots.map((slot) => (
									<li
										key={slot.key}
										className="flex items-center justify-between gap-3 px-3 py-2.5"
									>
										<span className="num text-[13px] text-fg">
											{slot.service}
											<span className="text-faint">:{slot.port}</span>
										</span>
										<span className="text-xs text-muted">hostname chosen when you deploy</span>
									</li>
								))}
							</ul>
							<p className="text-xs text-muted">
								Leave hostnames blank to generate them under your base domain, or set one per
								service in the deploy dialog.
							</p>
						</>
					)}
				</Section>
				<Section title="Variables">
					{t.generatedSecrets.length === 0 ? (
						<p className="text-[13px] text-muted">
							Nothing to configure. No secrets are generated.
						</p>
					) : (
						<>
							<ul className="divide-y divide-line-faint rounded-lg border">
								{t.generatedSecrets.map((g) => (
									<li
										key={`${g.service}:${g.env}`}
										className="flex items-center justify-between gap-3 px-3 py-2.5"
									>
										<span className="num flex min-w-0 items-center gap-2 text-[13px] text-fg">
											<LockKey aria-hidden className="size-3.5 shrink-0 text-faint" />
											<span className="truncate">{g.env}</span>
										</span>
										<span className="num shrink-0 text-xs text-faint">{g.service}</span>
									</li>
								))}
							</ul>
							<p className="text-xs text-muted">
								Generated for you on deploy and stored encrypted. Reveal them later from Secrets.
							</p>
						</>
					)}
				</Section>
			</div>

			{t.notes.length > 0 ? (
				<Section title="Notes">
					<ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13px] leading-relaxed text-muted marker:text-faint">
						{t.notes.map((n) => (
							<li key={n}>{n}</li>
						))}
					</ul>
				</Section>
			) : null}

			{links.length > 0 ? (
				<Section title="Links">
					<ul className="flex flex-wrap gap-2">
						{links.map(([label, href]) => (
							<li key={label}>
								<a
									href={href}
									target="_blank"
									rel="noreferrer noopener"
									className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong px-2.5 text-xs text-muted transition-colors hover:bg-white/[0.04] hover:text-fg focus-ring"
								>
									{label}
									<ArrowUpRight aria-hidden className="size-3" />
								</a>
							</li>
						))}
					</ul>
				</Section>
			) : null}

			<DeployDialog template={t} open={deploying} onOpenChange={setDeploying} />
		</div>
	);
}

export function TemplateDetailPage() {
	const { templateId = "" } = useParams();
	return (
		<RequirePermission permission="template:read">
			<div className="mx-auto w-full max-w-[1100px]">
				<Detail templateId={templateId} />
			</div>
		</RequirePermission>
	);
}
