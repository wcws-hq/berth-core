import { BellRinging, Plus } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { ChannelCard } from "./ChannelCard";
import { ChannelDialog } from "./ChannelDialog";
import { DeliveryHistory } from "./DeliveryHistory";
import type { ChannelDto, RuleDto, ScopeNames } from "./notification-model";
import { RuleDialog } from "./RuleDialog";
import {
	type ChannelsState,
	useChannels,
	useRulesByChannel,
	useScopeOptions,
} from "./use-notification-data";

type ChannelDialogState = { channel?: ChannelDto } | null;
type RuleDialogState = { channel: ChannelDto; rule?: RuleDto } | null;

function ChannelsSection({
	onCreate,
	onEdit,
	onAddRule,
	onEditRule,
	channels,
}: {
	onCreate: () => void;
	onEdit: (channel: ChannelDto) => void;
	onAddRule: (channel: ChannelDto) => void;
	onEditRule: (channel: ChannelDto, rule: RuleDto) => void;
	channels: ChannelsState;
}) {
	const can = useCan();
	const rules = useRulesByChannel();
	const scope = useScopeOptions();
	const scopeNames = useMemo<ScopeNames>(
		() => ({
			projects: new Map(scope.projects.map((p) => [p.id, p.label])),
			services: new Map(scope.services.map((s) => [s.id, s.label])),
		}),
		[scope.projects, scope.services],
	);

	if (channels.isPending) {
		return (
			<div
				role="status"
				className="flex flex-col gap-3"
				aria-busy="true"
				aria-label="Loading channels"
			>
				<Skeleton className="h-36 w-full" />
				<Skeleton className="h-36 w-full" />
			</div>
		);
	}
	if (channels.isError) {
		return (
			<ErrorState
				title="Could not load notification channels"
				error={channels.error}
				onRetry={() => void channels.refetch()}
				retrying={channels.isFetching}
			/>
		);
	}
	if (channels.items.length === 0) {
		return (
			<EmptyState
				icon={BellRinging}
				tone="metrics"
				title="No notification channels yet"
				description="Add a channel such as Slack, email or a webhook, then a rule that says which events to send there, for example failed deployments or a server going offline."
				actions={
					can("notification:create") ? (
						<Button variant="tint" leadingIcon={<Plus className="size-4" />} onClick={onCreate}>
							Add channel
						</Button>
					) : null
				}
			/>
		);
	}
	return (
		<div className="flex flex-col gap-3">
			{rules.isError ? (
				<ErrorState
					title="Could not load rules"
					error={rules.error}
					onRetry={() => void rules.refetch()}
				/>
			) : null}
			{channels.items.map((channel) => (
				<ChannelCard
					key={channel.id}
					channel={channel}
					rules={rules.byChannel.get(channel.id) ?? []}
					rulesLoading={rules.isPending}
					scopeNames={scopeNames}
					onEdit={() => onEdit(channel)}
					onAddRule={() => onAddRule(channel)}
					onEditRule={(rule) => onEditRule(channel, rule)}
				/>
			))}
		</div>
	);
}

function NotificationsContent() {
	const can = useCan();
	const channels = useChannels();
	const [channelDialog, setChannelDialog] = useState<ChannelDialogState>(null);
	const [ruleDialog, setRuleDialog] = useState<RuleDialogState>(null);
	return (
		<>
			<SectionHeader
				title="Notifications"
				section="notifications"
				description="Send alerts about deployments, backups, servers and scheduled jobs to Slack, email, a webhook and more. A channel is where a message goes; its rules decide which events it gets."
				actions={
					can("notification:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setChannelDialog({})}
						>
							Add channel
						</Button>
					) : null
				}
			/>
			<ChannelsSection
				channels={channels}
				onCreate={() => setChannelDialog({})}
				onEdit={(channel) => setChannelDialog({ channel })}
				onAddRule={(channel) => setRuleDialog({ channel })}
				onEditRule={(channel, rule) => setRuleDialog({ channel, rule })}
			/>
			<DeliveryHistory channels={channels.items} />
			{channelDialog ? (
				<ChannelDialog
					open
					onOpenChange={(o) => !o && setChannelDialog(null)}
					{...(channelDialog.channel ? { channel: channelDialog.channel } : {})}
				/>
			) : null}
			{ruleDialog ? (
				<RuleDialog
					open
					onOpenChange={(o) => !o && setRuleDialog(null)}
					channel={ruleDialog.channel}
					{...(ruleDialog.rule ? { rule: ruleDialog.rule } : {})}
				/>
			) : null}
		</>
	);
}

export function NotificationsPage() {
	return (
		<RequirePermission permission="notification:read">
			<NotificationsContent />
		</RequirePermission>
	);
}
