import { WarningCircle } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { daysLeftLabel, STATUS_META } from "@/features/certificates/certificate-model";
import { KIND_SPECS } from "@/features/dns-providers/dns-provider-model";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Combobox } from "@/ui/combobox";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { useDrainPages } from "./hooks";
import { certificateWarnings, dnsProviderHint } from "./routing-model";
import { useCertificates } from "./use-certificates";
import { useDnsProviders } from "./use-dns-providers";

interface PickerProps {
	value: string;
	onChange: (id: string) => void;
	disabled?: boolean;
}

interface Item {
	id: string;
	label: string;
	hint: string;
}

function OptionalIdPicker({
	items,
	loading,
	available,
	noneLabel,
	fallbackPlaceholder,
	value,
	onChange,
	disabled,
}: PickerProps & {
	items: readonly Item[];
	loading: boolean;
	available: boolean;
	noneLabel: string;
	fallbackPlaceholder: string;
}) {
	if (loading) return <Skeleton className="h-8 w-full" />;
	if (!available) {
		return (
			<Input
				mono
				value={value}
				disabled={disabled}
				placeholder={fallbackPlaceholder}
				autoComplete="off"
				onChange={(e) => onChange(e.target.value)}
			/>
		);
	}
	const known = value === "" || items.some((i) => i.id === value);
	return (
		<Combobox
			options={[
				{ value: "", label: noneLabel },
				...items.map((i) => ({ value: i.id, label: i.label, hint: i.hint })),
				...(known ? [] : [{ value, label: value, hint: "unlisted" }]),
			]}
			value={value}
			disabled={disabled}
			searchPlaceholder="Search"
			onValueChange={onChange}
		/>
	);
}

export function RegistryPicker(props: PickerProps) {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("registry:read");
	const query = useInfiniteQuery(
		trpc.registry.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(query);
	return (
		<OptionalIdPicker
			{...props}
			items={(query.data?.pages.flatMap((p) => p.items) ?? []).map((r) => ({
				id: r.id,
				label: r.name,
				hint: r.host,
			}))}
			loading={!can.loaded || (allowed && query.isPending)}
			available={allowed && !query.isError}
			noneLabel="None (public image)"
			fallbackPlaceholder="reg_..."
		/>
	);
}

export function GitProviderPicker({
	noneLabel = "None (public repository)",
	...props
}: PickerProps & { noneLabel?: string }) {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("gitProvider:read");
	const query = useInfiniteQuery(
		trpc.gitProvider.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(query);
	return (
		<OptionalIdPicker
			{...props}
			items={(query.data?.pages.flatMap((p) => p.items) ?? []).map((g) => ({
				id: g.id,
				label: g.name,
				hint: g.kind,
			}))}
			loading={!can.loaded || (allowed && query.isPending)}
			available={allowed && !query.isError}
			noneLabel={noneLabel}
			fallbackPlaceholder="gpr_..."
		/>
	);
}

const AUTOMATIC = "Automatic (Let's Encrypt)";

export interface CertificatePickerProps extends PickerProps {
	/** The domain host, to check that the chosen certificate covers it. */
	host: string;
	/** Certificates are served over HTTPS only; without it the picker is disabled. */
	https: boolean;
	label: string;
}

/**
 * Chooses the certificate a domain is served with: automatic (Let's Encrypt) or one uploaded under
 * Settings > Certificates. Shows the status and expiry of the choice and warns when it does not
 * cover the host or is about to lapse.
 */
export function CertificatePicker({
	value,
	onChange,
	host,
	https,
	disabled,
	label,
}: CertificatePickerProps) {
	const can = useCan();
	const { items, loading, available } = useCertificates();
	const chosen = items.find((c) => c.id === value);
	const off = disabled || !https;

	let control: ReactNode;
	if (loading) control = <Skeleton className="h-8 w-full" />;
	else if (!available) {
		control = (
			<Input
				mono
				aria-label={label}
				value={value}
				disabled={off}
				placeholder="Automatic"
				autoComplete="off"
				onChange={(e) => onChange(e.target.value)}
			/>
		);
	} else {
		control = (
			<Combobox
				options={[
					{ value: "", label: AUTOMATIC },
					...items.map((c) => ({
						value: c.id,
						label: c.name,
						hint: `${c.commonName}, ${STATUS_META[c.status].label.toLowerCase()}`,
						keywords: c.subjects,
					})),
					...(value !== "" && !chosen ? [{ value, label: value, hint: "unlisted" }] : []),
				]}
				value={value}
				disabled={off}
				searchPlaceholder="Search certificates"
				emptyLabel="No certificates uploaded"
				onValueChange={onChange}
				className="min-w-0"
			/>
		);
	}

	const warnings = chosen && https ? certificateWarnings(chosen, host) : [];
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<fieldset aria-label={label} className="m-0 min-w-0 flex-1 basis-60 border-0 p-0">
					{control}
				</fieldset>
				{chosen && https ? (
					<Badge size="sm" tone={STATUS_META[chosen.status].tone}>
						{STATUS_META[chosen.status].label}, {daysLeftLabel(chosen.status, chosen.daysLeft)}
					</Badge>
				) : null}
				{can("certificate:read") ? (
					<Link
						to="/settings/certificates"
						className="rounded-xs text-xs text-accent underline-offset-4 hover:underline focus-ring"
					>
						Manage certificates
					</Link>
				) : null}
			</div>
			{https ? null : (
				<p className="text-xs text-muted">
					Certificates are served over HTTPS. Turn HTTPS on to choose one.
				</p>
			)}
			{warnings.map((w) => (
				<p key={w} className="flex items-start gap-1.5 text-xs text-warn">
					<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
					<span>{w}</span>
				</p>
			))}
		</div>
	);
}

const HTTP_CHALLENGE = "None (HTTP challenge)";

export interface DnsProviderPickerProps extends PickerProps {
	label: string;
	wildcard: boolean;
	https: boolean;
	certificateId: string;
}

/**
 * Chooses the DNS provider that answers the certificate challenge of a domain. Only providers that exist can be
 * picked; with none, the control explains where to add one. Kubernetes services cannot use it, and the preflight
 * says so on the same path when one tries.
 */
export function DnsProviderPicker({
	value,
	onChange,
	disabled,
	label,
	wildcard,
	https,
	certificateId,
}: DnsProviderPickerProps) {
	const can = useCan();
	const { items, loading, available } = useDnsProviders();
	const chosen = items.find((p) => p.id === value);
	const hint = dnsProviderHint({
		wildcard,
		https,
		hasProviders: items.length > 0,
		providerId: value,
		certificateId,
	});

	let control: ReactNode;
	if (loading) control = <Skeleton className="h-8 w-full" />;
	else if (!available) {
		control = (
			<Input
				mono
				aria-label={label}
				value={value}
				disabled={disabled}
				placeholder="None"
				autoComplete="off"
				onChange={(e) => onChange(e.target.value)}
			/>
		);
	} else {
		control = (
			<Combobox
				options={[
					{ value: "", label: HTTP_CHALLENGE },
					...items.map((p) => ({ value: p.id, label: p.name, hint: KIND_SPECS[p.kind].label })),
					...(value !== "" && !chosen ? [{ value, label: value, hint: "unlisted" }] : []),
				]}
				value={value}
				disabled={disabled}
				searchPlaceholder="Search DNS providers"
				emptyLabel="No DNS providers"
				onValueChange={onChange}
				className="min-w-0"
			/>
		);
	}

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<fieldset aria-label={label} className="m-0 min-w-0 flex-1 basis-60 border-0 p-0">
					{control}
				</fieldset>
				{can("dnsProvider:read") ? (
					<Link
						to="/settings/dns-providers"
						className="rounded-xs text-xs text-accent underline-offset-4 hover:underline focus-ring"
					>
						{items.length === 0 && available ? "Add a DNS provider" : "Manage DNS providers"}
					</Link>
				) : null}
			</div>
			{hint ? <p className="text-xs text-muted">{hint}</p> : null}
		</div>
	);
}
