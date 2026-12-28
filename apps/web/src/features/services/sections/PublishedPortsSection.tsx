import { Info, WarningCircle } from "@phosphor-icons/react";
import { Link } from "react-router";
import { useCan } from "@/features/org/use-me";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { EmptyHint, PathIssues, useEditor } from "../form-kit";
import { BIND_ALL, BIND_LOOPBACK, hostPortWarnings, NODEPORT_NOTE } from "../routing-model";
import { replaceAt } from "../spec-form";
import { usePublishPolicy } from "../use-publish-policy";
import type { SectionProps } from "./types";

const link = "rounded-xs text-accent underline-offset-4 hover:underline focus-ring";

export function PublishedPortsSection({ form, onChange }: SectionProps) {
	const { readOnly, nodes } = useEditor();
	const can = useCan();
	const policy = usePublishPolicy();
	const kubernetes = nodes.options.find((n) => n.id === form.nodeId)?.runtime === "kubernetes";
	const disabledByPolicy = policy !== null && !policy.allowPublishedPorts;
	const bindChoice = policy === null || policy.allowPublishOnAllInterfaces;
	const listed = form.ports.map((p, i) => ({ p, i })).filter(({ p }) => p.container.trim() !== "");

	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="publishedPorts" />
			{disabledByPolicy ? (
				<div
					role="note"
					className="flex items-start gap-2.5 rounded-lg border border-line-strong bg-surface-1 px-4 py-3 text-[13px] text-muted"
				>
					<Info aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0 text-info" />
					<p>
						The organization policy does not allow published ports, so they cannot be turned on.
						Published ports skip the edge proxy, which is why an admin has to allow them under{" "}
						{can("settings:read") ? (
							<Link to="/settings/policy" className={link}>
								Settings, Policy
							</Link>
						) : (
							"Settings, Policy"
						)}
						.
					</p>
				</div>
			) : null}
			{kubernetes ? <p className="text-xs text-muted">{NODEPORT_NOTE}</p> : null}

			{listed.length === 0 ? (
				<EmptyHint>
					No ports to publish. Add a container port first, for example 25565/tcp, then publish it
					here.
				</EmptyHint>
			) : (
				<ul className="flex flex-col gap-3">
					{listed.map(({ p, i }) => {
						const patch = (change: Partial<typeof p>) =>
							onChange({ ...form, ports: replaceAt(form.ports, i, { ...p, ...change }) });
						const hostPort = Number(p.hostPort);
						const warnings = p.publish
							? hostPortWarnings(hostPort, {
									privilegedAllowed: policy?.allowPrivilegedHostPorts,
									kubernetes,
								})
							: [];
						const bindOptions = [
							{ value: BIND_LOOPBACK, label: "127.0.0.1 (this node only)" },
							{ value: BIND_ALL, label: "0.0.0.0 (all interfaces)" },
							...(p.bindAddress !== "" &&
							p.bindAddress !== BIND_LOOPBACK &&
							p.bindAddress !== BIND_ALL
								? [{ value: p.bindAddress, label: p.bindAddress }]
								: []),
						];
						return (
							<li key={p.rid} className="flex flex-col gap-2 rounded-lg border p-3">
								<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
									<div className="flex min-w-36 items-center gap-2.5 text-[13px]">
										<Switch
											aria-label={`Publish port ${p.container}/${p.protocol}`}
											checked={p.publish}
											disabled={readOnly || (disabledByPolicy && !p.publish)}
											onCheckedChange={(publish) =>
												patch({ publish, hostPort: p.hostPort || p.container })
											}
										/>
										<span className="num font-medium text-fg">
											{p.container}/{p.protocol}
										</span>
									</div>
									{p.publish ? (
										<>
											<div className="w-28">
												<Input
													mono
													inputMode="numeric"
													aria-label={`Host port for ${p.container}/${p.protocol}`}
													placeholder="Host port"
													value={p.hostPort}
													disabled={readOnly}
													onChange={(e) => patch({ hostPort: e.target.value })}
												/>
											</div>
											{kubernetes ? (
												<span className="text-xs text-muted">NodePort, every node address</span>
											) : bindChoice ? (
												<div className="w-56">
													<Select
														options={bindOptions}
														value={p.bindAddress === "" ? BIND_LOOPBACK : p.bindAddress}
														disabled={readOnly}
														onValueChange={(v) =>
															patch({ bindAddress: v === BIND_LOOPBACK ? "" : v })
														}
													/>
												</div>
											) : (
												<span className="text-xs text-muted">Binds 127.0.0.1 only (policy)</span>
											)}
										</>
									) : (
										<span className="text-xs text-muted">Not published</span>
									)}
								</div>
								<PathIssues path={`ports.${i}.publish`} />
								<PathIssues path={`ports.${i}.publish.hostPort`} />
								<PathIssues path={`ports.${i}.publish.bindAddress`} />
								{warnings.map((w) => (
									<p key={w.message} className="flex items-start gap-1.5 text-xs text-warn">
										<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
										<span>{w.message}</span>
									</p>
								))}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
