import {
	CheckCircle,
	PaperPlaneTilt,
	PencilSimple,
	Plus,
	Trash,
	WarningCircle,
	X,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { formatDateTime, formatRelative } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { Panel } from "@/ui/panel";
import { StatusDot } from "@/ui/status-dot";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import {
	type ChannelDto,
	eventsSummary,
	kindLabel,
	lastDeliveryInfo,
	type RuleDto,
	type ScopeNames,
	scopeSummary,
	type TestOutcome,
	testOutcome,
	thresholdSummary,
} from "./notification-model";
import { ProviderIcon } from "./ProviderIcon";

export interface ChannelCardProps {
	channel: ChannelDto;
	rules: readonly RuleDto[];
	rulesLoading: boolean;
	scopeNames: ScopeNames;
	onEdit: () => void;
	onAddRule: () => void;
	onEditRule: (rule: RuleDto) => void;
}

function RuleRow({
	rule,
	scopeNames,
	onEdit,
}: {
	rule: RuleDto;
	scopeNames: ScopeNames;
	onEdit: () => void;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [confirming, setConfirming] = useState(false);
	const refresh = () => void queryClient.invalidateQueries(trpc.notification.pathFilter());
	const toggle = useMutation(
		trpc.notification.rule.update.mutationOptions({
			onSuccess: refresh,
			onError: (e) =>
				toast.error("Could not change the rule", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.notification.rule.delete.mutationOptions({
			onSuccess: () => {
				refresh();
				toast.success("Rule deleted");
			},
		}),
	);
	const detail = [
		rule.thresholds ? thresholdSummary(rule.thresholds) : null,
		scopeSummary(rule.scope, scopeNames),
	]
		.filter((v): v is string => v !== null)
		.join(" | ");
	return (
		<li className="flex items-center gap-3 px-4 py-2.5">
			<div className="min-w-0 flex-1">
				<p className="flex items-center gap-2 text-[13px] font-medium text-fg">
					<span className="truncate">{rule.name}</span>
					{rule.enabled ? null : <Badge size="sm">Off</Badge>}
				</p>
				<p className="truncate text-xs text-muted" title={rule.events.join(", ")}>
					{eventsSummary(rule.events)}
				</p>
				<p className="truncate text-xs text-faint">{detail}</p>
			</div>
			{can("notification:update") ? (
				<>
					<Switch
						aria-label={`${rule.name} enabled`}
						checked={rule.enabled}
						disabled={toggle.isPending}
						onCheckedChange={(enabled) => toggle.mutate({ id: rule.id, enabled })}
					/>
					<IconButton
						label={`Edit ${rule.name}`}
						icon={<PencilSimple />}
						size="sm"
						onClick={onEdit}
					/>
				</>
			) : null}
			{can("notification:delete") ? (
				<IconButton
					label={`Delete ${rule.name}`}
					icon={<Trash />}
					size="sm"
					onClick={() => setConfirming(true)}
				/>
			) : null}
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				title={`Delete ${rule.name}?`}
				description="The channel stops receiving these events. Past deliveries stay in the history."
				confirmLabel="Delete rule"
				onConfirm={() => remove.mutateAsync({ id: rule.id })}
			/>
		</li>
	);
}

export function ChannelCard({
	channel,
	rules,
	rulesLoading,
	scopeNames,
	onEdit,
	onAddRule,
	onEditRule,
}: ChannelCardProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [outcome, setOutcome] = useState<TestOutcome | null>(null);
	const [deleting, setDeleting] = useState(false);
	const refresh = () => void queryClient.invalidateQueries(trpc.notification.pathFilter());

	const test = useMutation(
		trpc.notification.channel.test.mutationOptions({
			onSuccess: (result) => setOutcome(testOutcome(result)),
			onError: (e) => setOutcome({ ok: false, message: apiError(e).message }),
			onSettled: refresh,
		}),
	);
	const toggle = useMutation(
		trpc.notification.channel.update.mutationOptions({
			onSuccess: refresh,
			onError: (e) =>
				toast.error("Could not change the channel", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.notification.channel.delete.mutationOptions({
			onSuccess: () => {
				refresh();
				toast.success("Channel deleted", { description: channel.name });
			},
		}),
	);

	const last = lastDeliveryInfo(channel.lastDelivery);
	const lastAt = channel.lastDelivery?.at;
	const activeRules = useMemo(() => rules.filter((r) => r.enabled).length, [rules]);

	return (
		<Panel className="overflow-hidden" role="region" aria-label={channel.name}>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
				<span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line-strong bg-surface-2 text-accent">
					<ProviderIcon kind={channel.kind} className="size-[18px]" />
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<h3 className="truncate text-[14px] font-medium tracking-tight text-fg">
							{channel.name}
						</h3>
						<Badge size="sm">{kindLabel(channel.kind)}</Badge>
						{channel.enabled ? null : (
							<Badge size="sm" tone="warn">
								Disabled
							</Badge>
						)}
					</div>
					<p
						className="num mt-0.5 truncate text-xs text-muted"
						title="Host the credentials are bound to"
					>
						{channel.host || "No host"}
					</p>
				</div>
				<div className="flex items-center gap-1">
					{can("notification:test") ? (
						<Button
							size="sm"
							variant="outline"
							leadingIcon={<PaperPlaneTilt className="size-4" />}
							loading={test.isPending}
							loadingLabel="Testing"
							onClick={() => {
								setOutcome(null);
								test.mutate({ id: channel.id });
							}}
						>
							Test
						</Button>
					) : null}
					{can("notification:update") ? (
						<IconButton
							label={`Edit ${channel.name}`}
							icon={<PencilSimple />}
							size="sm"
							onClick={onEdit}
						/>
					) : null}
					{can("notification:delete") ? (
						<IconButton
							label={`Delete ${channel.name}`}
							icon={<Trash />}
							size="sm"
							onClick={() => setDeleting(true)}
						/>
					) : null}
					<span className="mx-1.5 h-5 w-px bg-line" aria-hidden />
					<Switch
						aria-label={`${channel.name} enabled`}
						checked={channel.enabled}
						disabled={!can("notification:update") || toggle.isPending}
						onCheckedChange={(enabled) => toggle.mutate({ id: channel.id, enabled })}
					/>
				</div>
			</div>

			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line-faint px-4 py-2 text-xs text-muted">
				<span className="inline-flex items-center gap-2">
					<StatusDot tone={last.tone} live={last.live} label={last.label} />
					{last.label}
					{lastAt ? (
						<span className="text-faint" title={formatDateTime(lastAt)}>
							{formatRelative(lastAt)}
						</span>
					) : null}
				</span>
				<span className="num text-faint">
					{channel.ruleCount === 0
						? "No rules"
						: `${channel.ruleCount} ${channel.ruleCount === 1 ? "rule" : "rules"}${
								rulesLoading || activeRules === rules.length ? "" : `, ${activeRules} on`
							}`}
				</span>
			</div>

			{outcome ? (
				<div
					role={outcome.ok ? "status" : "alert"}
					className={`flex items-start gap-2.5 border-t px-4 py-2.5 text-[13px] ${
						outcome.ok
							? "border-success/30 bg-success-soft text-success"
							: "border-danger/30 bg-danger-soft text-danger"
					}`}
				>
					{outcome.ok ? (
						<CheckCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
					) : (
						<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
					)}
					<p className="min-w-0 flex-1 break-words">{outcome.message}</p>
					<IconButton
						label="Dismiss test result"
						icon={<X />}
						size="sm"
						tooltip={false}
						onClick={() => setOutcome(null)}
					/>
				</div>
			) : null}

			<div className="border-t">
				<div className="flex items-center justify-between gap-3 px-4 py-2.5">
					<h4 className="text-[11px] font-medium tracking-wide text-faint uppercase">Rules</h4>
					{can("notification:create") ? (
						<Button
							size="sm"
							variant="ghost"
							leadingIcon={<Plus className="size-4" />}
							onClick={onAddRule}
						>
							Add rule
						</Button>
					) : null}
				</div>
				{rulesLoading ? (
					<p className="px-4 pb-3 text-xs text-muted">Loading rules...</p>
				) : rules.length === 0 ? (
					<p className="px-4 pb-3 text-xs leading-relaxed text-muted">
						This channel receives nothing yet. A rule picks the events it should get.
					</p>
				) : (
					<ul className="divide-y divide-line-faint border-t border-line-faint">
						{rules.map((rule) => (
							<RuleRow
								key={rule.id}
								rule={rule}
								scopeNames={scopeNames}
								onEdit={() => onEditRule(rule)}
							/>
						))}
					</ul>
				)}
			</div>

			<ConfirmAction
				open={deleting}
				onOpenChange={setDeleting}
				title={`Delete ${channel.name}?`}
				description="Its rules, stored credentials and delivery history are deleted with it."
				confirmLabel="Delete channel"
				onConfirm={() => remove.mutateAsync({ id: channel.id })}
			/>
		</Panel>
	);
}
