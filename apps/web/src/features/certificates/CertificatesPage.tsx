import { Certificate, LockKey, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { toast } from "@/ui/toast";
import {
	type CertificateDto,
	daysLeftLabel,
	EXPIRING_DAYS,
	keyLabel,
	STATUS_META,
	usedByLabel,
} from "./certificate-model";
import { RevealKeyDialog } from "./RevealKeyDialog";
import { UploadCertificateDialog } from "./UploadCertificateDialog";

const MAX_CHIPS = 4;

function Chips({ items, mono = false }: { items: readonly string[]; mono?: boolean }) {
	const shown = items.slice(0, MAX_CHIPS);
	const rest = items.length - shown.length;
	return (
		<span className="flex flex-wrap gap-1">
			{shown.map((s) => (
				<Badge key={s} size="sm" mono={mono}>
					{s}
				</Badge>
			))}
			{rest > 0 ? (
				<Badge size="sm" title={items.slice(MAX_CHIPS).join(", ")}>
					+{rest} more
				</Badge>
			) : null}
		</span>
	);
}

function CertificatesList({ onUpload }: { onUpload: () => void }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [deleting, setDeleting] = useState<CertificateDto | null>(null);
	const [revealing, setRevealing] = useState<CertificateDto | null>(null);

	const query = useInfiniteQuery(
		trpc.certificate.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const remove = useMutation(
		trpc.certificate.delete.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.certificate.pathFilter());
				toast.success("Certificate deleted");
			},
		}),
	);

	if (query.isPending) return <TableSkeleton rows={3} columns={5} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load certificates"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const items = query.data.pages.flatMap((p) => p.items);
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Certificate}
				tone="network"
				title="No certificates yet"
				description="Domains get Let's Encrypt certificates automatically. Upload your own chain and key when a domain needs a certificate from a private CA or a purchased wildcard."
				actions={
					can("certificate:create") ? (
						<Button variant="tint" leadingIcon={<Plus className="size-4" />} onClick={onUpload}>
							Upload certificate
						</Button>
					) : null
				}
			/>
		);
	}

	const showActions = can("certificate:reveal") || can("certificate:delete");
	return (
		<>
			<Table aria-label="Certificates">
				<TableHeader>
					<TableRow>
						<TableHead>Certificate</TableHead>
						<TableHead>Issuer and key</TableHead>
						<TableHead>Validity</TableHead>
						<TableHead>Used by</TableHead>
						{showActions ? (
							<TableHead className="w-24">
								<span className="sr-only">Actions</span>
							</TableHead>
						) : null}
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((c) => {
						const meta = STATUS_META[c.status];
						return (
							<TableRow key={c.id}>
								<TableCell className="max-w-[22rem] align-top">
									<p className="font-medium">{c.name}</p>
									{c.commonName && !(c.subjects.length === 1 && c.subjects[0] === c.commonName) ? (
										<p className="num mt-0.5 truncate text-xs text-muted" title={c.commonName}>
											{c.commonName}
										</p>
									) : null}
									{c.subjects.length > 0 ? (
										<div className="mt-1.5">
											<Chips items={c.subjects} mono />
										</div>
									) : null}
									<p className="mt-1.5 text-[11px] text-faint">
										Added {formatDateTime(c.createdAt)}
									</p>
								</TableCell>
								<TableCell className="align-top">
									<p className="max-w-[14rem] truncate text-[13px] text-muted" title={c.issuer}>
										{c.issuer}
									</p>
									<p className="num mt-0.5 text-xs text-faint">{keyLabel(c.keyType, c.keyBits)}</p>
								</TableCell>
								<TableCell className="align-top">
									<div className="flex items-center gap-2">
										<Badge tone={meta.tone}>{meta.label}</Badge>
										<span className="num text-xs text-muted">
											{daysLeftLabel(c.status, c.daysLeft)}
										</span>
									</div>
									<p className="num mt-1 text-[11px] leading-relaxed text-faint">
										{formatDateTime(c.notBefore)}
										<br />
										to {formatDateTime(c.notAfter)}
									</p>
								</TableCell>
								<TableCell className="align-top">
									{c.usedBy.length === 0 ? (
										<span className="text-xs text-faint">{usedByLabel(c.usedBy)}</span>
									) : (
										<Chips items={c.usedBy.map((s) => s.name)} />
									)}
								</TableCell>
								{showActions ? (
									<TableCell className="align-top">
										<div className="flex items-center justify-end gap-0.5">
											{can("certificate:reveal") ? (
												<IconButton
													label={`Reveal private key of ${c.name}`}
													icon={<LockKey />}
													size="sm"
													onClick={() => setRevealing(c)}
												/>
											) : null}
											{can("certificate:delete") ? (
												<IconButton
													label={`Delete ${c.name}`}
													icon={<Trash />}
													size="sm"
													onClick={() => setDeleting(c)}
												/>
											) : null}
										</div>
									</TableCell>
								) : null}
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			<RevealKeyDialog
				certificate={revealing}
				onOpenChange={(o) => {
					if (!o) setRevealing(null);
				}}
			/>
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "certificate"}?`}
				description={
					deleting && deleting.usedBy.length > 0
						? `${deleting.name} is still used by ${deleting.usedBy.map((s) => s.name).join(", ")}. Deleting is refused while a service uses it: switch those domains to another certificate first.`
						: "The stored chain and private key are removed for good. A certificate that a service still uses cannot be deleted; the API lists those services if you try."
				}
				confirmLabel="Delete certificate"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</>
	);
}

function CertificatesContent() {
	const can = useCan();
	const [uploading, setUploading] = useState(false);
	return (
		<>
			<SectionHeader
				title="Certificates"
				section="certificates"
				description={`TLS certificates you upload and attach to a domain instead of Let's Encrypt. Certificates with ${EXPIRING_DAYS} days or less left are flagged, and a certificate.expiring notification can warn you before they lapse.`}
				actions={
					can("certificate:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setUploading(true)}
						>
							Upload certificate
						</Button>
					) : null
				}
			/>
			<CertificatesList onUpload={() => setUploading(true)} />
			<UploadCertificateDialog open={uploading} onOpenChange={setUploading} />
		</>
	);
}

export function CertificatesPage() {
	return (
		<RequirePermission permission="certificate:read">
			<CertificatesContent />
		</RequirePermission>
	);
}
