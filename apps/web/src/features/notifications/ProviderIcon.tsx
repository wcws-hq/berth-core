import {
	Bell,
	BellRinging,
	DiscordLogo,
	EnvelopeSimple,
	type Icon,
	MicrosoftTeamsLogo,
	SlackLogo,
	TelegramLogo,
	WebhooksLogo,
} from "@phosphor-icons/react";
import type { NotificationChannelKind } from "@wcws/shared";
import { cn } from "@/lib/cn";

const ICONS: Record<NotificationChannelKind, Icon> = {
	slack: SlackLogo,
	discord: DiscordLogo,
	telegram: TelegramLogo,
	teams: MicrosoftTeamsLogo,
	email: EnvelopeSimple,
	gotify: BellRinging,
	ntfy: Bell,
	webhook: WebhooksLogo,
};

export function ProviderIcon({
	kind,
	className,
}: {
	kind: NotificationChannelKind;
	className?: string;
}) {
	const Glyph = ICONS[kind];
	return <Glyph aria-hidden className={cn("size-4", className)} />;
}
