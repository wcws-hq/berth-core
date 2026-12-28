import type { DnsFixResult } from "@wcws/shared";
import { useRef } from "react";
import { cn } from "@/lib/cn";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { dnsNotesFor, dnsNoteText } from "../dns-check-model";
import { AddRowButton, EmptyHint, PathIssues, RemoveRowButton, useEditor } from "../form-kit";
import { CertificatePicker, DnsProviderPicker } from "../pickers";
import { isWildcardHost, suggestedWwwRedirect, withWildcard, wwwNoteHost } from "../routing-model";
import { newRid, removeAt, replaceAt } from "../spec-form";
import type { SectionProps } from "./types";
import { ValidateDns } from "./ValidateDns";

/** Column captions shown once above a table of rows; each control also carries its own aria-label. */
function Captions({ columns, template }: { columns: readonly string[]; template: string }) {
	return (
		<div aria-hidden className={cn("eyebrow hidden items-end gap-2 sm:grid", template)}>
			{columns.map((c) => (
				<span key={c}>{c}</span>
			))}
			<span className="w-7" />
		</div>
	);
}

const PORT_ROW = "sm:grid-cols-[minmax(0,1fr)_7rem_1.75rem]";

export function PortsSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="ports" />
			{form.ports.length === 0 ? (
				<EmptyHint>
					No ports exposed. Add the port your process listens on, for example 8080 for an HTTP API.
				</EmptyHint>
			) : (
				<div className="flex flex-col gap-2">
					<Captions columns={["Container port", "Protocol"]} template={PORT_ROW} />
					{form.ports.map((p, i) => (
						<div key={p.rid} className="flex flex-col gap-1">
							<div
								className={cn(
									"grid grid-cols-[minmax(0,1fr)_6rem_1.75rem] items-center gap-2",
									PORT_ROW,
								)}
							>
								<Input
									mono
									inputMode="numeric"
									aria-label={`Port ${i + 1} container port`}
									placeholder="8080"
									value={p.container}
									disabled={readOnly}
									onChange={(e) =>
										onChange({
											...form,
											ports: replaceAt(form.ports, i, { ...p, container: e.target.value }),
										})
									}
								/>
								<Select
									options={[
										{ value: "tcp", label: "TCP" },
										{ value: "udp", label: "UDP" },
									]}
									value={p.protocol}
									disabled={readOnly}
									onValueChange={(v) =>
										onChange({
											...form,
											ports: replaceAt(form.ports, i, {
												...p,
												protocol: v === "udp" ? "udp" : "tcp",
											}),
										})
									}
								/>
								{readOnly ? (
									<span />
								) : (
									<RemoveRowButton
										label={`Remove port ${i + 1}`}
										onClick={() => onChange({ ...form, ports: removeAt(form.ports, i) })}
									/>
								)}
							</div>
							<PathIssues path={`ports.${i}.container`} />
							<PathIssues path={`ports.${i}.protocol`} />
						</div>
					))}
				</div>
			)}
			{readOnly ? null : (
				<AddRowButton
					onClick={() =>
						onChange({
							...form,
							ports: [
								...form.ports,
								{
									rid: newRid(),
									container: "",
									protocol: "tcp",
									publish: false,
									hostPort: "",
									bindAddress: "",
								},
							],
						})
					}
				>
					Add port
				</AddRowButton>
			)}
			<PathIssues path="ports" />
		</div>
	);
}

const VOLUME_ROW = "sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_6rem_1.75rem]";

export function VolumesSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="volumes" />
			{form.volumes.length === 0 ? (
				<EmptyHint>
					No volumes. The container filesystem is discarded on every deploy. Add a volume for
					uploads, SQLite files or anything else that must persist.
				</EmptyHint>
			) : (
				<div className="flex flex-col gap-2">
					<Captions columns={["Name", "Mount path", "Size (GiB)"]} template={VOLUME_ROW} />
					{form.volumes.map((v, i) => (
						<div key={v.rid} className="flex flex-col gap-1">
							<div className={cn("grid grid-cols-2 items-center gap-2", VOLUME_ROW)}>
								<Input
									mono
									aria-label={`Volume ${i + 1} name`}
									placeholder="uploads"
									value={v.name}
									disabled={readOnly}
									onChange={(e) =>
										onChange({
											...form,
											volumes: replaceAt(form.volumes, i, { ...v, name: e.target.value }),
										})
									}
								/>
								<Input
									mono
									aria-label={`Volume ${i + 1} mount path`}
									placeholder="/var/lib/storefront"
									value={v.mountPath}
									disabled={readOnly}
									onChange={(e) =>
										onChange({
											...form,
											volumes: replaceAt(form.volumes, i, { ...v, mountPath: e.target.value }),
										})
									}
								/>
								<Input
									mono
									inputMode="numeric"
									aria-label={`Volume ${i + 1} size in GiB`}
									value={v.sizeGiB}
									disabled={readOnly}
									onChange={(e) =>
										onChange({
											...form,
											volumes: replaceAt(form.volumes, i, { ...v, sizeGiB: e.target.value }),
										})
									}
								/>
								{readOnly ? (
									<span />
								) : (
									<RemoveRowButton
										label={`Remove volume ${i + 1}`}
										onClick={() => onChange({ ...form, volumes: removeAt(form.volumes, i) })}
									/>
								)}
							</div>
							<PathIssues path={`volumes.${i}.name`} />
							<PathIssues path={`volumes.${i}.mountPath`} />
							<PathIssues path={`volumes.${i}.sizeGiB`} />
						</div>
					))}
				</div>
			)}
			{readOnly ? null : (
				<AddRowButton
					onClick={() =>
						onChange({
							...form,
							volumes: [...form.volumes, { rid: newRid(), name: "", mountPath: "", sizeGiB: "1" }],
						})
					}
				>
					Add volume
				</AddRowButton>
			)}
			<PathIssues path="volumes" />
		</div>
	);
}

const DOMAIN_ROW = "sm:grid-cols-[minmax(0,1fr)_7rem_8rem_3.5rem_1.75rem]";

const DNS_PROVIDER_NOTE =
	"Leave this on None for a normal domain, including one behind the Cloudflare proxy. A provider here is only for wildcard certificates, or when the server cannot open port 80. To let Berth set your DNS records, add the token under Settings, DNS providers; it is used automatically.";

/** What Berth did about a domain's DNS record while the service was saved: created one, or tried and could not. */
function DnsNotes({ notes }: { notes: readonly DnsFixResult[] }) {
	return (
		<>
			{notes.map((n) => {
				const note = dnsNoteText(n);
				return note ? (
					<p
						key={`${n.host}:${n.outcome}`}
						role="status"
						className={cn(
							"text-xs leading-relaxed",
							note.tone === "warn" ? "text-warn" : "text-muted",
						)}
					>
						{note.text}
					</p>
				) : null;
			})}
		</>
	);
}

export function DomainsSection({ form, onChange }: SectionProps) {
	const { readOnly, wwwTouched, dnsNotes } = useEditor();
	const focusedHost = useRef("");
	const exposed = form.ports.map((p) => p.container).filter((c) => c.trim() !== "");
	const wwwNote = wwwNoteHost(
		form.domains.map((d) => d.host),
		form.wwwRedirect,
	);
	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="domains" />
			{form.domains.length === 0 ? (
				<EmptyHint>
					No domains. Add one, for example shop.halloran.supply, to make the service reachable from
					a browser.
				</EmptyHint>
			) : (
				<div className="flex flex-col gap-2">
					<Captions columns={["Hostname", "Port", "Path", "HTTPS"]} template={DOMAIN_ROW} />
					{form.domains.map((d, i) => {
						const portOptions = [...new Set([...exposed, ...(d.port ? [d.port] : [])])].map(
							(p) => ({
								value: p,
								label: p,
							}),
						);
						return (
							<div
								key={d.rid}
								className="flex flex-col gap-1.5 border-t pt-3 first:border-t-0 first:pt-0"
							>
								<div className={cn("grid grid-cols-2 items-center gap-2", DOMAIN_ROW)}>
									<Input
										mono
										aria-label={`Domain ${i + 1} hostname`}
										placeholder="shop.halloran.supply"
										value={d.host}
										disabled={readOnly}
										autoCapitalize="none"
										spellCheck={false}
										className="col-span-2 sm:col-span-1"
										wrapperClassName="col-span-2 sm:col-span-1"
										onFocus={() => {
											focusedHost.current = d.host.trim();
										}}
										onBlur={() => {
											// Only a host the user just changed suggests anything, and a choice made by hand stays.
											const next = suggestedWwwRedirect(d.host, form.wwwRedirect);
											if (
												d.host.trim() !== focusedHost.current &&
												!wwwTouched?.current &&
												next !== form.wwwRedirect
											) {
												onChange({ ...form, wwwRedirect: next });
											}
										}}
										onChange={(e) =>
											onChange({
												...form,
												domains: replaceAt(form.domains, i, { ...d, host: e.target.value }),
											})
										}
									/>
									{portOptions.length > 0 ? (
										<Select
											options={portOptions}
											value={d.port}
											disabled={readOnly}
											placeholder="Port"
											onValueChange={(v) =>
												onChange({
													...form,
													domains: replaceAt(form.domains, i, { ...d, port: v }),
												})
											}
										/>
									) : (
										<Input
											mono
											inputMode="numeric"
											aria-label={`Domain ${i + 1} port`}
											placeholder="8080"
											value={d.port}
											disabled={readOnly}
											onChange={(e) =>
												onChange({
													...form,
													domains: replaceAt(form.domains, i, { ...d, port: e.target.value }),
												})
											}
										/>
									)}
									<Input
										mono
										aria-label={`Domain ${i + 1} path`}
										placeholder="/"
										value={d.path}
										disabled={readOnly}
										onChange={(e) =>
											onChange({
												...form,
												domains: replaceAt(form.domains, i, { ...d, path: e.target.value }),
											})
										}
									/>
									<Switch
										aria-label={`Domain ${i + 1} HTTPS`}
										checked={d.https}
										disabled={readOnly}
										onCheckedChange={(v) =>
											onChange({ ...form, domains: replaceAt(form.domains, i, { ...d, https: v }) })
										}
									/>
									{readOnly ? (
										<span />
									) : (
										<RemoveRowButton
											label={`Remove domain ${i + 1}`}
											onClick={() => onChange({ ...form, domains: removeAt(form.domains, i) })}
										/>
									)}
								</div>
								<PathIssues path={`domains.${i}.host`} />
								<PathIssues path={`domains.${i}.port`} />
								<PathIssues path={`domains.${i}.path`} />
								<PathIssues path={`domains.${i}.https`} />
								<div className="grid items-start gap-2 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
									<span aria-hidden className="eyebrow pt-0.5 max-sm:hidden">
										Wildcard
									</span>
									<div className="flex items-start gap-3">
										<Switch
											aria-label={`Domain ${i + 1} wildcard`}
											checked={isWildcardHost(d.host)}
											disabled={readOnly}
											onCheckedChange={(v) =>
												onChange({
													...form,
													domains: replaceAt(form.domains, i, {
														...d,
														host: withWildcard(d.host, v),
													}),
												})
											}
										/>
										<p className="text-xs leading-relaxed text-muted">
											Serve every direct subdomain of the name (*.example.com). It needs a DNS
											provider or a custom certificate, because Let's Encrypt only issues wildcard
											certificates through a DNS challenge.
										</p>
									</div>
								</div>
								<PathIssues path={`domains.${i}.wildcard`} />
								<div className="grid items-start gap-2 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
									<span aria-hidden className="eyebrow pt-2 max-sm:hidden">
										DNS provider
									</span>
									<div className="flex min-w-0 flex-col gap-1.5">
										<DnsProviderPicker
											label={`Domain ${i + 1} DNS provider`}
											value={d.dnsProviderId}
											wildcard={isWildcardHost(d.host)}
											https={d.https}
											certificateId={d.certificateId}
											disabled={readOnly}
											onChange={(dnsProviderId) =>
												onChange({
													...form,
													// One source for the certificate: a provider replaces a chosen certificate.
													domains: replaceAt(form.domains, i, {
														...d,
														dnsProviderId,
														certificateId: dnsProviderId === "" ? d.certificateId : "",
													}),
												})
											}
										/>
										<p className="text-xs leading-relaxed text-muted">{DNS_PROVIDER_NOTE}</p>
									</div>
								</div>
								<PathIssues path={`domains.${i}.dnsProviderId`} />
								<div className="grid items-start gap-2 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
									<span aria-hidden className="eyebrow pt-2 max-sm:hidden">
										Certificate
									</span>
									<CertificatePicker
										label={`Domain ${i + 1} certificate`}
										value={d.certificateId}
										host={d.host}
										https={d.https}
										disabled={readOnly}
										onChange={(certificateId) =>
											onChange({
												...form,
												domains: replaceAt(form.domains, i, {
													...d,
													certificateId,
													dnsProviderId: certificateId === "" ? d.dnsProviderId : "",
												}),
											})
										}
									/>
								</div>
								<PathIssues path={`domains.${i}.certificateId`} />
								<div className="grid items-start gap-2 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
									<span aria-hidden className="eyebrow pt-1.5 max-sm:hidden">
										DNS
									</span>
									<div className="flex min-w-0 flex-col gap-2">
										<ValidateDns host={d.host} index={i} wwwRedirect={form.wwwRedirect} />
										<DnsNotes notes={dnsNotesFor(dnsNotes ?? [], d.host)} />
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
			{readOnly ? null : (
				<AddRowButton
					onClick={() =>
						onChange({
							...form,
							domains: [
								...form.domains,
								{
									rid: newRid(),
									host: "",
									port: exposed[0] ?? "",
									path: "/",
									https: true,
									certificateId: "",
									dnsProviderId: "",
								},
							],
						})
					}
				>
					Add domain
				</AddRowButton>
			)}
			<PathIssues path="domains" />
			{wwwNote ? (
				<p className="text-xs leading-relaxed text-muted">
					{`www.${wwwNote} also reaches this service: it redirects to ${wwwNote}. It needs its own DNS record, and Berth can set it.`}
				</p>
			) : null}
		</div>
	);
}
