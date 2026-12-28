import { useMutation } from "@tanstack/react-query";
import type { DomainDnsFix, WwwRedirect } from "@wcws/shared";
import { Link } from "react-router";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
	canCheckHost,
	dnsCheckBadge,
	fixButtonLabel,
	fixResultLines,
	inSyncLine,
	NO_PROVIDER_LINE,
} from "../dns-check-model";
import { useEditor } from "../form-kit";
import { wwwCounterpart } from "../routing-model";

const MUTED = "text-xs leading-relaxed text-muted";

/** What Berth can do about the record at the DNS provider, under the result of the check. */
function FixPanel({
	fix,
	pending,
	onFix,
}: {
	fix: DomainDnsFix;
	pending: boolean;
	onFix: () => void;
}) {
	switch (fix.state) {
		case "ready":
			return (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<Button variant="primary" size="sm" loading={pending} onClick={onFix}>
						{fixButtonLabel(fix)}
					</Button>
					{fix.summary ? <span className={MUTED}>{fix.summary}</span> : null}
				</div>
			);
		case "in_sync":
			return <p className={MUTED}>{inSyncLine(fix)}</p>;
		case "no_provider":
			return (
				<>
					{fix.message ? <p className={MUTED}>{fix.message}</p> : null}
					<p className={MUTED}>
						{NO_PROVIDER_LINE}{" "}
						<Link
							to="/settings/dns-providers"
							className="rounded-xs text-fg underline underline-offset-4 focus-ring"
						>
							Open DNS providers
						</Link>
					</p>
				</>
			);
		case "conflict":
		case "error":
		case "unsupported":
		case "unsaved":
			return fix.message ? <p className={MUTED}>{fix.message}</p> : null;
	}
}

/**
 * Look up a host's DNS on demand and say whether it points at the server of a saved service. No polling.
 * When the organization's DNS provider can see the zone, it also says what Berth would change and offers to do it.
 */
export function DnsCheck({
	host,
	serviceId,
	srSuffix = "",
	label,
}: {
	host: string;
	serviceId: string;
	/** Appended to the button label for screen readers, for example ` for domain 2`. */
	srSuffix?: string;
	/** The name checked, shown first when it is not the one in the row above (the www counterpart). */
	label?: string;
}) {
	const trpc = useTRPC();
	const check = useMutation(trpc.service.checkDomain.mutationOptions());
	const fix = useMutation(trpc.service.fixDomainDns.mutationOptions());
	const result = check.data;
	const badge = result ? dnsCheckBadge(result.status) : null;
	const input = { id: serviceId, host: host.trim() };
	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-2">
				{label ? <span className="num text-xs text-fg">{label}</span> : null}
				<Button
					variant="outline"
					size="sm"
					loading={check.isPending}
					disabled={!canCheckHost(host)}
					title={canCheckHost(host) ? undefined : "Enter a hostname first"}
					onClick={() => {
						fix.reset();
						check.mutate(input);
					}}
				>
					Validate DNS
					<span className="sr-only">{srSuffix}</span>
				</Button>
				{badge ? (
					<Badge size="sm" tone={badge.tone}>
						{badge.label}
					</Badge>
				) : null}
			</div>
			{result ? (
				<p role="status" className={MUTED}>
					{result.note}
				</p>
			) : null}
			{result?.fix ? (
				<FixPanel
					fix={result.fix}
					pending={fix.isPending}
					// The check runs again once the record changed, so the badge and the line follow it.
					onFix={() => fix.mutate(input, { onSuccess: () => check.mutate(input) })}
				/>
			) : null}
			{fix.data ? (
				<ul role="status" className="flex flex-col gap-0.5 text-xs text-success">
					{fixResultLines(fix.data.results).map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
			) : null}
			{check.isError ? (
				<p role="alert" className="text-xs text-danger">
					{apiError(check.error).message}
				</p>
			) : null}
			{fix.isError ? (
				<p role="alert" className="text-xs text-danger">
					{apiError(fix.error).message}
				</p>
			) : null}
		</div>
	);
}

/**
 * The check of one domain row of the service editor; only a saved service can be checked. With a www redirect on, the
 * www counterpart of the host needs a record too, so it gets its own check below.
 */
export function ValidateDns({
	host,
	index,
	wwwRedirect = "none",
}: {
	host: string;
	index: number;
	wwwRedirect?: WwwRedirect;
}) {
	const { serviceId } = useEditor();
	if (!serviceId) return null;
	const other = wwwRedirect === "none" ? null : wwwCounterpart(host);
	return (
		<div className="flex flex-col gap-3">
			<DnsCheck host={host} serviceId={serviceId} srSuffix={` for domain ${index + 1}`} />
			{other ? (
				<DnsCheck host={other} serviceId={serviceId} srSuffix={` for ${other}`} label={other} />
			) : null}
		</div>
	);
}
