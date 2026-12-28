import { Trash } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { TriggersSection } from "@/features/runtime/TriggersSection";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { SectionChip } from "@/ui/section-chip";
import { CONFIG_GROUPS, type ConfigSectionKey, sectionMeta } from "@/ui/section-map";
import { toast } from "@/ui/toast";
import { useIssues } from "../form-kit";
import { ConfigSidebar, ConfigStrip } from "../sections/ConfigNav";
import { DOMAIN_TAB_SECTIONS, issueCountsBySection, sectionById } from "../sections/registry";
import { useActiveSection } from "../sections/use-active-section";
import type { ServiceTabContext } from "../service-context";

function DangerZone({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	// Offered only after the node turned out to be unreachable: the record goes, the workload stays there.
	const [forceOpen, setForceOpen] = useState(false);
	const remove = useMutation(trpc.service.remove.mutationOptions());
	const { service } = ctx;

	async function destroy(force: boolean) {
		try {
			await remove.mutateAsync({ id: service.id, force });
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			void queryClient.invalidateQueries(trpc.project.pathFilter());
			toast.success("Service deleted", { description: service.name });
			ctx.onDeleted();
		} catch (e) {
			const info = apiError(e);
			if (!force && info.code === "AGENT_OFFLINE") {
				setForceOpen(true);
				return;
			}
			toast.error("Could not delete the service", { description: info.message });
		}
	}

	return (
		<section
			aria-label="Danger zone"
			data-tone="danger"
			className="flex flex-col gap-4 rounded-lg border border-sec-line bg-sec-bg p-5 sm:flex-row sm:items-center sm:justify-between"
		>
			<div className="flex min-w-0 items-start gap-3.5">
				<SectionChip id="danger" size="lg" />
				<div className="min-w-0">
					<h2 className="text-[15px] font-semibold tracking-tight text-sec-fg">
						Delete this service
					</h2>
					<p className="mt-1 max-w-[60ch] text-[13px] text-muted">
						Stops and removes the workload from {ctx.environmentName}, then deletes the service. Its
						revision history is deleted with it. Volumes and secrets are not touched. This cannot be
						undone.
					</p>
				</div>
			</div>
			<Button
				variant="danger"
				leadingIcon={<Trash className="size-4" />}
				onClick={() => setOpen(true)}
			>
				Delete service
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={`Delete ${service.name}?`}
				description="The workload is removed from its node first. A deployment in progress is cancelled."
				confirmLabel="Delete service"
				tone="danger"
				requireText={service.name}
				onConfirm={() => destroy(false)}
			/>
			<ConfirmDialog
				open={forceOpen}
				onOpenChange={setForceOpen}
				title="The node is offline"
				description={`${service.name} cannot be removed from its node right now. You can delete the service anyway; any containers already on that node keep running there until you remove them by hand.`}
				confirmLabel="Delete anyway"
				tone="danger"
				onConfirm={() => destroy(true)}
			/>
		</section>
	);
}

/** Panels follow the sidebar groups, so the page reads top to bottom in the order of the index. */
const CONFIG_ORDER: readonly ConfigSectionKey[] = CONFIG_GROUPS.flatMap((g) => g.sections);
const panelId = (id: ConfigSectionKey) => `cfg-${id}`;

/**
 * Every spec section on one page, with a sticky grouped index on wide screens and a scrolling row of
 * the same sections on narrow ones. Saving is handled by the page's save bar.
 */
export function ConfigurationTab({ ctx }: { ctx: ServiceTabContext }) {
	const { form } = ctx.draft;
	const issues = useIssues();
	const counts = useMemo(() => issueCountsBySection(issues), [issues]);
	const [active, setActive] = useActiveSection(CONFIG_ORDER, panelId);
	const select = (id: ConfigSectionKey) => {
		setActive(id);
		ctx.jumpToSection(id);
	};
	return (
		<div className="grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-5 lg:grid-cols-[13.5rem_minmax(0,1fr)]">
			<ConfigSidebar active={active} counts={counts} onSelect={select} />
			<ConfigStrip active={active} counts={counts} onSelect={select} />
			<div className="flex min-w-0 flex-col gap-10">
				{ctx.readOnly ? (
					<p className="rounded-lg border border-line-strong bg-surface-1 px-4 py-3 text-[13px] text-muted">
						You can read this configuration but not change it. Editing needs the service:update
						permission.
					</p>
				) : null}
				{CONFIG_ORDER.map((id, i) => {
					const { Component } = sectionById(id);
					return (
						<section
							key={id}
							id={panelId(id)}
							aria-label={sectionMeta(id).label}
							className={i === 0 ? "scroll-mt-24" : "scroll-mt-24 border-t pt-10"}
						>
							<Component form={form} onChange={ctx.draft.setForm} />
						</section>
					);
				})}
				<section id="cfg-triggers" aria-label="Triggers" className="scroll-mt-24 border-t pt-10">
					<TriggersSection ctx={ctx} />
				</section>
				{ctx.can("service:delete") ? (
					<div className="border-t pt-10">
						<DangerZone ctx={ctx} />
					</div>
				) : null}
			</div>
		</div>
	);
}

export function EnvironmentTab({ ctx }: { ctx: ServiceTabContext }) {
	const { Component } = sectionById("environment");
	return (
		<div className="max-w-3xl">
			<Component form={ctx.draft.form} onChange={ctx.draft.setForm} />
		</div>
	);
}

export function DomainsTab({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<div className="flex max-w-4xl flex-col gap-10">
			{DOMAIN_TAB_SECTIONS.map((id, i) => {
				const { Component } = sectionById(id);
				return (
					<section
						key={id}
						aria-label={sectionMeta(id).label}
						className={i === 0 ? undefined : "border-t pt-10"}
					>
						<Component form={ctx.draft.form} onChange={ctx.draft.setForm} />
						{id === "domains" ? (
							<p className="mt-6 text-xs text-muted">
								A domain targets one of the service's exposed ports.{" "}
								<button
									type="button"
									onClick={() => ctx.jumpToSection("ports")}
									className="rounded-xs text-accent underline-offset-4 hover:underline focus-ring"
								>
									Manage ports
								</button>
							</p>
						) : null}
					</section>
				);
			})}
		</div>
	);
}
