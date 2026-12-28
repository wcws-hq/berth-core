import { LockSimple } from "@phosphor-icons/react";
import type { GeneratedHost } from "@wcws/shared";
import type { ReactNode } from "react";
import { CopyButton } from "@/ui/copy-button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Segmented, type SegmentedOption } from "@/ui/segmented";
import type { DomainChoice } from "./guided-model";

type Mode = DomainChoice["mode"];

/** The DNS record that sends a custom domain to the server, as three plain facts. */
export function dnsRecordFor(
	host: string,
	serverAddress: string | null,
): { type: "A" | "AAAA"; name: string; value: string; known: boolean } {
	const type = serverAddress?.includes(":") ? "AAAA" : "A";
	return {
		type,
		name: host.trim().toLowerCase(),
		value: serverAddress ?? "Your server's public IP address",
		known: serverAddress !== null,
	};
}

function Row({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-3 border-b border-line-faint py-2 last:border-b-0">
			<dt className="text-xs text-muted">{label}</dt>
			<dd className="flex min-w-0 items-center gap-1.5 text-[13px] text-fg">{children}</dd>
		</div>
	);
}

/**
 * The address of the app. The default is a free generated one with HTTPS; it is only offered when Berth really
 * knows an address that works (an organization base domain, or the server's public IP). Your own domain shows
 * the exact DNS record to create.
 */
export function DomainPicker({
	choice,
	onChange,
	generated,
	serverAddress,
	error,
	disabled,
}: {
	choice: DomainChoice;
	onChange: (next: DomainChoice) => void;
	generated: GeneratedHost | null;
	serverAddress: string | null;
	error: string | undefined;
	disabled?: boolean;
}) {
	const options: SegmentedOption<Mode>[] = [
		...(generated ? [{ value: "generated" as const, label: "Free address" }] : []),
		{ value: "custom", label: "My own domain" },
		{ value: "none", label: "No domain yet" },
	];
	// without a usable free address, "free address" cannot be chosen; the app simply gets no domain yet
	const value: Mode = choice.mode === "generated" && !generated ? "none" : choice.mode;
	const record = choice.mode === "custom" ? dnsRecordFor(choice.host, serverAddress) : null;
	return (
		<div className="flex flex-col gap-4">
			<Segmented<Mode>
				label="Domain"
				value={value}
				disabled={disabled}
				options={options}
				onValueChange={(next) =>
					onChange(next === "custom" ? { mode: "custom", host: "" } : { mode: next })
				}
			/>
			{!generated ? (
				<p className="max-w-[60ch] text-xs text-muted">
					A free address needs this server's public IP address, and Berth does not know it yet. Use
					your own domain, or add one later from the app page.
				</p>
			) : null}
			{value === "generated" && generated ? (
				<div className="flex flex-col gap-2">
					<p className="flex min-w-0 items-center gap-2 text-[13px] text-fg">
						<LockSimple aria-hidden className="size-4 shrink-0 text-accent" weight="fill" />
						<span className="num truncate">{generated.host}</span>
					</p>
					<p className="max-w-[60ch] text-xs text-muted">
						{generated.source === "base-domain"
							? "Free, built from your organization's base domain, with HTTPS."
							: "Free, ready as soon as your app is live, with HTTPS. Nothing to set up."}
					</p>
				</div>
			) : null}
			{value === "none" ? (
				<p className="max-w-[60ch] text-xs text-muted">
					Your app will run but not be reachable from the internet. You can add a domain later.
				</p>
			) : null}
			{choice.mode === "custom" ? (
				<div className="flex flex-col gap-4">
					<Field label="Your domain" error={error ?? null} helper="For example app.example.com.">
						<Input
							mono
							value={choice.host}
							disabled={disabled}
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							placeholder="app.example.com"
							onChange={(e) => onChange({ mode: "custom", host: e.target.value })}
						/>
					</Field>
					{record && choice.host.trim() !== "" ? (
						<section
							aria-label="DNS record to create"
							className="rounded-lg border border-line-strong bg-surface-1 px-3.5 py-2"
						>
							<p className="py-1.5 text-xs text-muted">
								At the company that manages your domain, create this record:
							</p>
							<dl>
								<Row label="Type">{record.type}</Row>
								<Row label="Name">
									<span className="num truncate">{record.name}</span>
									<CopyButton value={record.name} label="Copy name" />
								</Row>
								<Row label="Value">
									<span className={record.known ? "num truncate" : "truncate text-muted"}>
										{record.value}
									</span>
									{record.known ? <CopyButton value={record.value} label="Copy value" /> : null}
								</Row>
							</dl>
							<p className="py-2 text-xs text-muted">
								Some providers want only the first part of the name, for example "app". Changes can
								take a few minutes. After you deploy, you can check the record on the next screen.
							</p>
						</section>
					) : null}
				</div>
			) : null}
		</div>
	);
}
