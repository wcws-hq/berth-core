import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ServiceTabContext } from "@/features/services/service-context";
import { apiError, useTRPC } from "@/lib/trpc";
import { SectionHeader } from "@/ui/section-header";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";

/**
 * Webhook behaviour of a git-sourced service (`service.setTriggers`). These are not part of the spec, so
 * a change applies at once and does not create a revision.
 */
export function TriggersSection({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { service } = ctx;
	const source = service.spec.source;
	const linked = source.type === "git" && Boolean(source.gitProviderId);
	const [pending, setPending] = useState<"autoDeploy" | "previewsEnabled" | null>(null);
	const setTriggers = useMutation(trpc.service.setTriggers.mutationOptions());
	const canEdit = ctx.can("service:update") && linked;

	async function change(
		next: { autoDeploy: boolean; previewsEnabled: boolean },
		field: NonNullable<typeof pending>,
	) {
		setPending(field);
		try {
			await setTriggers.mutateAsync({ id: service.id, ...next });
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			toast.success("Triggers updated");
		} catch (e) {
			toast.error("Could not update triggers", { description: apiError(e).message });
		} finally {
			setPending(null);
		}
	}

	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="triggers" />
			{linked ? null : (
				<p className="rounded-lg border border-line-strong bg-surface-1 px-4 py-3 text-[13px] text-muted">
					{source.type === "git"
						? "Link this repository to a Git provider in the Source section to turn triggers on."
						: "Triggers apply to services built from a Git repository. This service runs a prebuilt image."}
				</p>
			)}
			<ul className="divide-y rounded-lg border">
				<li className="flex items-start justify-between gap-6 px-4 py-3.5">
					<div className="min-w-0">
						<label htmlFor="trigger-auto" className="text-[13px] font-medium text-fg">
							Deploy on push
						</label>
						<p className="mt-0.5 text-xs text-muted">
							{source.type === "git" ? (
								<>
									A push to <span className="num text-fg">{source.ref}</span> builds and deploys the
									new commit.
								</>
							) : (
								"A push to the tracked branch builds and deploys the new commit."
							)}
						</p>
					</div>
					<Switch
						id="trigger-auto"
						checked={service.autoDeploy}
						disabled={!canEdit || pending !== null}
						onCheckedChange={(v) =>
							void change({ autoDeploy: v, previewsEnabled: service.previewsEnabled }, "autoDeploy")
						}
					/>
				</li>
				<li className="flex items-start justify-between gap-6 px-4 py-3.5">
					<div className="min-w-0">
						<label htmlFor="trigger-previews" className="text-[13px] font-medium text-fg">
							Pull request previews
						</label>
						<p className="mt-0.5 text-xs text-muted">
							Each open pull request gets its own short-lived copy of the service with a preview
							domain. It is removed when the pull request closes.
						</p>
					</div>
					<Switch
						id="trigger-previews"
						checked={service.previewsEnabled}
						disabled={!canEdit || pending !== null}
						onCheckedChange={(v) =>
							void change({ autoDeploy: service.autoDeploy, previewsEnabled: v }, "previewsEnabled")
						}
					/>
				</li>
			</ul>
		</div>
	);
}
