import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, SettingsBlock } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	type PolicyField,
	type PolicyFormState,
	parseFormState,
	policyPatch,
	toFormState,
} from "./policy-form";

function ToggleRow({
	id,
	title,
	description,
	checked,
	disabled,
	onChange,
}: {
	id: string;
	title: string;
	description: string;
	checked: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<div className="flex items-start justify-between gap-6 py-3">
			<div className="min-w-0">
				<label htmlFor={id} className="text-[13px] font-medium text-fg">
					{title}
				</label>
				<p className="mt-0.5 max-w-[52ch] text-xs leading-relaxed text-muted">{description}</p>
			</div>
			<Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
		</div>
	);
}

function PolicyForm() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const policy = useQuery(trpc.settings.get.queryOptions());
	const [form, setForm] = useState<PolicyFormState | null>(null);
	const [submitted, setSubmitted] = useState(false);

	useEffect(() => {
		if (policy.data) setForm(toFormState(policy.data));
	}, [policy.data]);

	const update = useMutation(
		trpc.settings.update.mutationOptions({
			onSuccess: async (next) => {
				queryClient.setQueryData(trpc.settings.get.queryKey(), next);
				toast.success("Policy saved", {
					description: "New deployments are checked against it immediately.",
				});
			},
		}),
	);

	if (policy.isPending || !form) {
		if (policy.isError) {
			return (
				<ErrorState
					title="Could not load the policy"
					error={policy.error}
					onRetry={() => void policy.refetch()}
					retrying={policy.isFetching}
				/>
			);
		}
		return <Skeleton className="h-80 w-full" />;
	}

	const canEdit = can("settings:update");
	const parsed = parseFormState(form);
	const errors: Partial<Record<PolicyField, string>> = parsed.ok ? {} : parsed.errors;
	const current = policy.data;
	const patch = parsed.ok && current ? policyPatch(current, parsed.value) : {};
	const dirty = Object.keys(patch).length > 0;
	const set = <K extends keyof PolicyFormState>(key: K, value: PolicyFormState[K]) =>
		setForm((f) => (f ? { ...f, [key]: value } : f));
	const shown = (f: PolicyField) => (submitted ? errors[f] : undefined);
	const disabled = !canEdit || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		if (!parsed.ok || !dirty) return;
		update.mutate(patch);
	}

	return (
		<form onSubmit={submit} noValidate aria-label="Deployment policy">
			{update.isError ? (
				<FormAlert className="mb-6">{apiError(update.error).message}</FormAlert>
			) : null}
			<SettingsBlock
				title="Image sources"
				description="Where container images may come from. These rules are checked on every deploy, in both Docker and Kubernetes."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<Field
						label="Allowed registries"
						error={shown("registries")}
						helper="One host per line, optionally with a port. Leave empty to allow any registry."
					>
						<Textarea
							mono
							rows={4}
							placeholder={"ghcr.io\nregistry.example.com:5000"}
							value={form.registries}
							disabled={disabled}
							onChange={(e) => set("registries", e.target.value)}
						/>
					</Field>
					<ToggleRow
						id="block-latest"
						title="Block the latest tag"
						description="Images without a pinned tag or digest are rejected instead of only warned about, so a deploy always means a known version."
						checked={form.blockLatestTag}
						disabled={disabled}
						onChange={(v) => set("blockLatestTag", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Runtime hardening"
				description="Limits applied to every workload this organization runs."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="allow-baseline"
						title="Allow the baseline security profile"
						description="Services run with the restricted pod security profile. Enable this to let a project opt into the weaker baseline profile when an image cannot run restricted."
						checked={form.allowBaselineProfile}
						disabled={disabled}
						onChange={(v) => set("allowBaselineProfile", v)}
					/>
					<Field
						label="Maximum replicas"
						error={shown("maxReplicas")}
						helper="Per service. Empty uses the platform maximum of 50."
					>
						<Input
							inputMode="numeric"
							className="num"
							wrapperClassName="max-w-[10rem]"
							placeholder="50"
							value={form.maxReplicas}
							disabled={disabled}
							onChange={(e) => set("maxReplicas", e.target.value)}
						/>
					</Field>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Resource limits"
				description="Ceilings for one service, checked when it is saved and again by the server that runs it. Empty means no limit, which is how every organization starts."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<Field
						label="Maximum memory per replica (MiB)"
						error={shown("maxMemoryMiB")}
						helper="For example 2048. A service that asks for more is refused."
					>
						<Input
							inputMode="numeric"
							className="num"
							wrapperClassName="max-w-[10rem]"
							placeholder="no limit"
							value={form.maxMemoryMiB}
							disabled={disabled}
							onChange={(e) => set("maxMemoryMiB", e.target.value)}
						/>
					</Field>
					<Field
						label="Maximum CPU per replica (millicores)"
						error={shown("maxCpuMillis")}
						helper="1000 is one core. A service that asks for more is refused."
					>
						<Input
							inputMode="numeric"
							className="num"
							wrapperClassName="max-w-[10rem]"
							placeholder="no limit"
							value={form.maxCpuMillis}
							disabled={disabled}
							onChange={(e) => set("maxCpuMillis", e.target.value)}
						/>
					</Field>
					<Field
						label="Maximum volumes per service"
						error={shown("maxVolumes")}
						helper="0 means no service may have a volume."
					>
						<Input
							inputMode="numeric"
							className="num"
							wrapperClassName="max-w-[10rem]"
							placeholder="no limit"
							value={form.maxVolumes}
							disabled={disabled}
							onChange={(e) => set("maxVolumes", e.target.value)}
						/>
					</Field>
					<Field
						label="Largest volume (GiB)"
						error={shown("maxVolumeGiB")}
						helper="Docker does not enforce a volume's size itself, so this limits what can be asked for, not what a volume can grow to."
					>
						<Input
							inputMode="numeric"
							className="num"
							wrapperClassName="max-w-[10rem]"
							placeholder="no limit"
							value={form.maxVolumeGiB}
							disabled={disabled}
							onChange={(e) => set("maxVolumeGiB", e.target.value)}
						/>
					</Field>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Build and scan"
				description="Where git builds push images, and what happens to an image before it rolls out."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<Field
						label="Build registry"
						error={shown("buildRegistry")}
						helper="Host and optional port that git builds push to. Credentials come from a registry entry with the same host."
					>
						<Input
							mono
							placeholder="localhost:5001"
							autoCapitalize="none"
							spellCheck={false}
							value={form.buildRegistry}
							disabled={disabled}
							onChange={(e) => set("buildRegistry", e.target.value)}
						/>
					</Field>
					<ToggleRow
						id="allow-local-registries"
						title="Allow local registries"
						description="Lets registries on loopback, for example localhost:5001, be added and tested. Off by default as an SSRF guard."
						checked={form.allowLocalRegistries}
						disabled={disabled}
						onChange={(v) => set("allowLocalRegistries", v)}
					/>
					<ToggleRow
						id="scan-images"
						title="Scan images before rollout"
						description="Every image is checked with the node's vulnerability scanner before it is rolled out."
						checked={form.scanImages}
						disabled={disabled}
						onChange={(v) => set("scanImages", v)}
					/>
					<ToggleRow
						id="block-critical"
						title="Fail deployments on critical findings"
						description="With scanning on, a CRITICAL vulnerability fails the deployment."
						checked={form.blockCriticalVulnerabilities}
						disabled={disabled || !form.scanImages}
						onChange={(v) => set("blockCriticalVulnerabilities", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Published ports"
				description="Ports a service opens on the server itself, next to the edge proxy. Off by default."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="allow-published-ports"
						title="Allow published ports"
						description="Lets a service publish a TCP or UDP port on the host (a NodePort on Kubernetes). Published ports bypass the edge proxy, so they get none of its TLS termination, authentication or redirects."
						checked={form.allowPublishedPorts}
						disabled={disabled}
						onChange={(v) => set("allowPublishedPorts", v)}
					/>
					<ToggleRow
						id="allow-publish-all-interfaces"
						title="Allow publishing on all interfaces"
						description="Lets a published port listen on 0.0.0.0, reachable from every network the server is on. Without this a port must bind a specific address such as 127.0.0.1. Kubernetes NodePorts listen on every node address, so this must be on before a service can use one."
						checked={form.allowPublishOnAllInterfaces}
						disabled={disabled || !form.allowPublishedPorts}
						onChange={(v) => set("allowPublishOnAllInterfaces", v)}
					/>
					<ToggleRow
						id="allow-privileged-host-ports"
						title="Allow privileged host ports"
						description="Lets a published port use a host port below 1024. Ports reserved by the platform, such as the edge proxy and the agent gateway, stay blocked either way."
						checked={form.allowPrivilegedHostPorts}
						disabled={disabled || !form.allowPublishedPorts}
						onChange={(v) => set("allowPrivilegedHostPorts", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Extra networks"
				description="Existing Docker networks a service may join next to its environment network. Off by default."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="allow-extra-networks"
						title="Allow extra networks"
						description="Lets a service name Docker networks to join. A shared network connects the service to everything else attached to it. Networks of the platform, and the bridge, host and none networks, stay blocked either way. Docker nodes only."
						checked={form.allowExtraNetworks}
						disabled={disabled}
						onChange={(v) => set("allowExtraNetworks", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Shared host names"
				description="Whether two services may share one host name at different paths. Off by default."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="allow-domain-path-split"
						title="Allow a longer path on a shared host"
						description="Lets a service serve, for example, app.example.com/login while another service serves app.example.com/. The longer path wins, so the first service takes that part of the second one's traffic. Services that already do this keep working whatever this says. The app does not check who owns a host name."
						checked={form.allowDomainPathSplit}
						disabled={disabled}
						onChange={(v) => set("allowDomainPathSplit", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Image updates"
				description="Whether Berth checks for newer images and for known vulnerabilities in the images your services run."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="auto-check-image-updates"
						title="Check for image updates"
						description="Once a day Berth asks each registry whether a service's image tag now points at a different image. Nothing is pulled until you choose to update."
						checked={form.autoCheckImageUpdates}
						disabled={disabled}
						onChange={(v) => set("autoCheckImageUpdates", v)}
					/>
					<ToggleRow
						id="auto-scan-images"
						title="Scan images for vulnerabilities"
						description="Once a week Berth scans the image of each running service for known vulnerabilities. The scanner image is about 264 MB and its database cache about 1.7 GB on each server. Off by default. You can always scan one service by hand."
						checked={form.autoScanImages}
						disabled={disabled}
						onChange={(v) => set("autoScanImages", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="DNS records"
				description="Whether Berth may create DNS records for your domains through a DNS provider token."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="auto-dns-records"
						title="Set DNS records automatically"
						description="Off by default. When on, and a service is saved or deployed with a domain that has no DNS record yet, and one of your DNS provider tokens can see the zone, Berth creates the record. A record that already exists is never changed automatically; you get a Fix DNS button instead, which works whether this is on or off."
						checked={form.autoDnsRecords}
						disabled={disabled}
						onChange={(v) => set("autoDnsRecords", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Private targets"
				description="Where notification channels may send to, where single sign-on providers may live, and where a database import may read from."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<ToggleRow
						id="allow-private-notification-targets"
						title="Allow private notification targets"
						description="Lets self-hosted Gotify, ntfy, SMTP and webhook channels point at loopback and LAN addresses. Off by default as an SSRF guard. Link-local and cloud metadata addresses stay blocked either way."
						checked={form.allowPrivateNotificationTargets}
						disabled={disabled}
						onChange={(v) => set("allowPrivateNotificationTargets", v)}
					/>
					<ToggleRow
						id="allow-private-sso-providers"
						title="Allow private single sign-on providers"
						description="Lets an identity provider such as a self-hosted Keycloak or Authentik live on a loopback or LAN address, and be reached over plain http. Off by default as an SSRF guard. Link-local and cloud metadata addresses stay blocked either way."
						checked={form.allowPrivateSsoProviders}
						disabled={disabled}
						onChange={(v) => set("allowPrivateSsoProviders", v)}
					/>
					<ToggleRow
						id="allow-private-probes"
						title="Allow private uptime probes from nodes"
						description="Lets an uptime check that runs from a node reach loopback and private addresses of that node's network even when the check is not tied to a service on it. Checks tied to a service on the node can always do this. Off by default. Cloud metadata addresses stay blocked either way."
						checked={form.allowPrivateProbes}
						disabled={disabled}
						onChange={(v) => set("allowPrivateProbes", v)}
					/>
					<ToggleRow
						id="allow-private-import-sources"
						title="Allow private database import sources"
						description="Lets a database import read from a server on a loopback or private network address, for example an old database server in your own network. Off by default as an SSRF guard. Link-local and cloud metadata addresses stay blocked either way."
						checked={form.allowPrivateImportSources}
						disabled={disabled}
						onChange={(v) => set("allowPrivateImportSources", v)}
					/>
				</div>
			</SettingsBlock>
			<SettingsBlock
				title="Domains and certificates"
				description="Defaults for the gateway: generated hostnames and the contact used for Let's Encrypt."
			>
				<div className="flex max-w-xl flex-col gap-5">
					<Field
						label="Base domain"
						error={shown("baseDomain")}
						helper="Services get generated hostnames under this domain, for example api.production.apps.example.com."
					>
						<Input
							mono
							placeholder="apps.example.com"
							autoCapitalize="none"
							spellCheck={false}
							value={form.baseDomain}
							disabled={disabled}
							onChange={(e) => set("baseDomain", e.target.value)}
						/>
					</Field>
					<Field
						label="ACME contact email"
						error={shown("acmeEmail")}
						helper="Receives certificate expiry notices."
					>
						<Input
							type="email"
							placeholder="ops@example.com"
							value={form.acmeEmail}
							disabled={disabled}
							onChange={(e) => set("acmeEmail", e.target.value)}
						/>
					</Field>
				</div>
			</SettingsBlock>
			{canEdit ? (
				<div className="flex items-center gap-3 pt-2">
					<Button
						type="submit"
						variant="primary"
						loading={update.isPending}
						loadingLabel="Saving"
						disabled={!dirty}
					>
						Save policy
					</Button>
					{dirty ? (
						<Button
							variant="ghost"
							disabled={update.isPending}
							onClick={() => policy.data && setForm(toFormState(policy.data))}
						>
							Discard changes
						</Button>
					) : null}
				</div>
			) : (
				<p className="text-xs text-faint">
					You need the settings:update permission to change the policy.
				</p>
			)}
		</form>
	);
}

export function PolicyPage() {
	return (
		<RequirePermission permission="settings:read">
			<PolicyForm />
		</RequirePermission>
	);
}
