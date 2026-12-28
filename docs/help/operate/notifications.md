---

title: Get alerts in Slack, email and more
summary: Set up a notification channel (Slack, Discord, Telegram, Teams, email, Gotify, ntfy or a signed webhook) and choose which events are sent to it.
order: 60
tags: [notifications, alerts, slack, email, webhook]
audience: intermediate
---

Notifications tell you when something needs attention: a deployment failed, a server went offline, a backup did not finish, a certificate is about to expire. {{app}} sends them to the places you already look at, such as a chat channel or an inbox.

Two ideas make it work:

- A **channel** is where messages go. For example "the #ops channel in Slack" or "ops@example.com".
- A **rule** belongs to a channel and decides which events it receives. For example "failed deployments and offline servers".

A channel with no rules sends nothing. You need both.

## What you need

- Permission to create notification channels and rules (owners and admins have it by default).
- For each provider, something you create on the provider's side. The sections below list what.
- For self-hosted targets on your own network (Gotify, ntfy, an SMTP mail server, or a webhook receiver): an owner or admin must first turn on **Allow private notification targets** in **Settings**, **Policy**. See the end of this guide.

## Add a channel

1. Open **Settings** and choose the **Notifications** tab.
2. Click **Add channel**. In an empty list, the same button is in the empty state.
3. Pick the type of channel. The type cannot be changed later.
4. Type a **Name**, for example `On-call alerts`.
5. Fill in the fields for the type (see below).
6. Leave **Enabled** on, then save.

All secrets are encrypted when stored and are never shown again. When you edit a channel, leave a secret field empty to keep the stored value.

## Provider setup

### Slack

You need an incoming webhook. In Slack, create an app with an incoming webhook for the channel you want, and copy its URL.

- **Webhook URL**: it looks like `https://hooks.slack.com/services/...`. Other hosts are refused.

### Discord

In Discord, open the channel's settings, then **Integrations**, then **Webhooks**, and create a webhook.

- **Webhook URL**: it must be on `discord.com` and have a path that starts with `/api/webhooks/`.

### Telegram

Telegram messages are sent by a bot you create.

1. In Telegram, talk to `@BotFather` and create a bot. It gives you a token.
2. Add the bot to the chat or channel that should receive alerts.
3. In {{app}} fill in:
   - **Bot token**: for example `123456789:AA...`.
   - **Chat id**: a numeric id such as `-1001234567890`, or `@channelname` for a public channel.

### Microsoft Teams

Use a Workflows webhook, or a channel connector, in Teams.

- **Webhook URL**: it must be on a host Microsoft documents for Teams webhooks: `webhook.office.com` (tenant names such as `contoso.webhook.office.com`), `logic.azure.com`, `environment.api.powerplatform.com`, or the older `outlook.office.com` connector address. Other `office.com` and `microsoft.com` addresses are refused.

### Email

Email goes through your own SMTP server. SMTP is the standard way programs send mail.

- **Recipients**: up to 10 addresses, for example `ops@example.com`. Click the add button for more rows.
- **SMTP host**: for example `smtp.example.com`.
- **Port**: the form suggests 587 for STARTTLS, 465 for TLS and 25 for None. Use the port your mail provider documents.
- **Encryption**: **STARTTLS** upgrades a plain connection and usually uses port 587. **TLS** is encrypted from the start and usually uses port 465. **None** is unencrypted and usually uses port 25. Choose STARTTLS or TLS whenever your server allows it.
- **Username** and **Password**: optional, for servers that need a login.
- **From address**: the sender shown on the mail, for example `berth@example.com`.

### Gotify

Gotify is a self-hosted push notification server.

- **Base URL**: the address of your Gotify server without a path, for example `https://gotify.example.com`.
- **Application token**: create an application in Gotify and copy its token.

### ntfy

ntfy publishes messages to a topic. Anyone who knows the topic name on a public server can read it.

- **Base URL**: `https://ntfy.sh`, or your own server.
- **Topic**: letters, digits, `-` and `_`. Pick a hard to guess name, for example `wcws-alerts-7f3k9q`.
- **Access token**: optional. Only for protected topics.

### Webhook (signed JSON)

A webhook sends the notification to any web address you control, so a program of yours can react to it.

- **URL**: for example `https://hooks.example.com/berth`. It receives one JSON `POST` per notification.
- **Signing secret**: at least 16 characters. Click **Generate** to make one, and copy it now because it is encrypted and cannot be shown again. A generated secret replaces the stored one, so update your receiver too.

Each request has a body like this:

```json
{
	"id": "delivery id",
	"event": "deployment.failed",
	"title": "short title",
	"text": "message text",
	"link": "link to the item in the dashboard",
	"fields": [],
	"createdAt": "2026-11-16T09:30:00.000Z"
}
```

It also has two headers: `x-wcws-timestamp` and `x-wcws-signature`. The signature is `sha256=` followed by the HMAC-SHA256 of the text `<timestamp>.<raw body>`, computed with your signing secret. Your receiver should recompute it from the raw body and compare, and refuse requests whose timestamp is old.

## Test the channel

Each channel card has a **Test** button. It sends a test message at once and shows the result right on the card. A disabled channel still sends a test. Do this before you add rules.

## Add a rule

1. On the channel's card, click **Add rule**.
2. Type a **Name**, for example `Production failures`.
3. Tick the events to send. They are grouped: Deployments, Canary rollouts, Backups, Restores, Scaling, Nodes, Services, Schedules, Certificates, Uptime checks, Cleanup and Updates. Each has a short description.
4. If you ticked **Node resource limit crossed**, fill in **Resource limits**: a percentage for **CPU**, **Memory** and **Disk**, and **For**, the number of minutes the limit must stay crossed. Leave a limit empty to ignore that resource.
5. Choose the **Scope**: **All projects and services**, or **Selected**, where you pick projects and services. A service matches when it is in a picked project or is picked itself.
6. Save with **Add rule**.

A rule has an on and off switch. A disabled rule sends nothing.

### The events you can choose

- Deployment succeeded, failed or rolled back.
- Canary moved to a new step, canary promoted, canary rolled back.
- Service scaled, service fell asleep, service woke up.
- Backup succeeded or failed. Restore succeeded or failed.
- Node went offline, node came back online, node resource limit crossed.
- Service unhealthy (it started failing its health checks).
- Scheduled job failed.
- Certificate expiring (announced at 30, 14, 7, 3, 1 and 0 days).
- Check went down, check recovered, check is slow, check certificate expiring.
- Server cleanup finished or failed.
- Update available (a newer {{app}} release was found).
- Agent update failed (a server did not take the automatic update of its agent).

> **Tip:** A good first setup is one channel with one rule that has Deployment failed, Backup failed, Node went offline and Certificate expiring. That covers most surprises without noise.

## Read the delivery history

Below the channels, **Delivery history** lists every message, newest first. Columns: **Status**, **Event**, **Channel**, **Message** and **Attempts**. You can filter by channel and status. A message can be **Pending**, **Sending**, **Succeeded** or **Failed**.

If a send fails because of a temporary problem, {{app}} tries again with growing waits (starting at 30 seconds, never more than 15 minutes) up to six attempts in total. After that the delivery is marked **Failed**. Delivery rows show the reason when they have one.

## Safety rules that can surprise you

- **Provider hosts are checked.** Slack, Discord, Teams and Telegram messages may only go to those services' own hosts. This stops a channel from being used to send requests to other places.
- **Little of a failed answer is kept.** When a service answers with an error, the delivery history keeps the status and at most 200 characters of the start of its answer, with secrets removed. It keeps none of the answer for a channel that may point at a private address (when private notification targets are allowed), so a channel cannot be used to read pages of services inside your network.
- **Private targets are off by default.** Gotify, ntfy, email and webhook channels run on infrastructure you control, so they could be pointed at your internal network. By default {{app}} refuses addresses on your own network. To allow them, an owner or admin turns on **Allow private notification targets** in **Settings**, **Policy**, under **Private targets**. Link-local and cloud metadata addresses stay blocked either way.
- **Credentials stay tied to a host.** If you change the host of a channel (for example the Gotify address), you must type the token or password again. The stored one will not follow it.

## What you should see

- A channel card with a green last delivery after you press **Test**.
- The rule listed under **Rules** on the card, with its events.
- Rows in **Delivery history** with the status **Succeeded** when a real event happens.

## Common problems

- **Nothing arrives.** Check that the channel is enabled, it has an enabled rule, and the rule's scope includes the project. Look at **Delivery history** for a failed row.
- **The test fails for a self-hosted target.** Turn on **Allow private notification targets** in the policy if the target is on your network.
- **Slack or Teams says the URL is not allowed.** Use the exact webhook URL the service gave you. Addresses on other hosts are refused.
- **Telegram test fails.** The bot has not been added to the chat, or the chat id is wrong.
- **Too many alerts.** Narrow the rule's scope, or remove events like Service scaled that fire often.
- **The webhook receiver rejects the signature.** Hash the raw body, not parsed JSON, and use the timestamp header exactly as sent.
