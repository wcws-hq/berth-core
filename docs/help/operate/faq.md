---

title: Frequently asked questions
summary: Short, honest answers to the questions people ask most about running, securing and updating {{app}}.
order: 200
tags: [faq, questions, basics]
audience: beginner
---

These are quick answers. Each one links to the guide that goes deeper. If a limit exists, the answer says so.

## Basics

### Where do my apps actually run?

On the same machine as {{app}} by default: one server runs the dashboard, the API, the database and your apps, and shows up tagged **This server**. You can also add other Docker servers or Kubernetes clusters for more room or other places. See [Add and manage a Docker server](docker-servers.md) and [Connect a Kubernetes cluster](kubernetes-clusters.md).

### Can I run my apps on the same machine as {{app}}?

Yes, and that is the default. The installer asks "Run your apps on this server too?", and with yes one proxy serves both the dashboard and your apps. If you installed the control plane alone, run `sudo berth apps enable` on it. You can turn it off again with `sudo berth apps disable`. Wildcard certificates through a DNS provider need an extra server, because they are not available on the shared proxy.

### Do I need Kubernetes?

No. A plain Linux server with Docker is enough, and it is the better-tested path. Kubernetes is for people who already have a cluster. It has some limits: no scale to zero, and wildcard domains need a custom certificate.

### Do my servers need open ports for {{app}} to reach them?

No. Each agent connects out to the control server on port 4443, so the server needs no inbound port for {{app}}. App servers still need ports 80 and 443 open to the internet so visitors can reach your apps.

### What happens to my apps if the control server goes down?

They keep running. You lose control until it is back: no deploys, no restarts from the dashboard, no new metrics. The same is true if an agent is down. Only that one server loses control.

### Which processors are supported?

Linux on amd64 (x86_64), for the control server and for the agent. The agent installer refuses other processors.

## Access and security

### Can people sign up on their own?

No. Accounts are created during first setup and by invitation. See [People, roles and single sign-on](users-roles-and-sso.md).

### Does an invitation send an email?

No. {{app}} shows you a link once, and you send it yourself. The link works once and expires after seven days.

### I forgot my password. How do I reset it?

{{app}} does not send email, so a reset starts with a person. An owner or admin opens **Settings**, **Members**, clicks the key icon on your row and gives you the one time link it shows. You open it, choose a new password and sign in. The link works once and expires after 30 minutes. If nobody else can help, whoever runs the control server can print a link with `docker compose exec control-plane wcws reset-password --email you@example.com`. See [Troubleshooting](troubleshooting.md#i-forgot-my-password). Keep two owners so one lost password never locks you out.

### I lost my two-factor device. Can an admin turn it off?

No. Two-factor authentication exists to stop someone who has only the password, so it cannot be switched off from the dashboard. The person who runs the control server can do it with `docker compose exec control-plane wcws reset-2fa --email you@example.com --yes`. Resetting a password does not turn two-factor off. See [Troubleshooting](troubleshooting.md#i-lost-my-phone-and-my-recovery-codes).

### Are my secrets safe?

Secrets are encrypted before they are stored, and the key is kept outside the database, so a copy of the database alone reveals nothing. That key can be read by anyone with root access on the control server, and a person who can deploy a service can make it print its own secrets. See [Why the master key needs its own backup](master-key.md) and [Security checklist for a fresh install](security-checklist.md).

### What is the master key, and what if I lose it?

It is the key that encrypts every secret. If you lose it, the secrets cannot be recovered, and every server must be enrolled again. Back it up separately from the database. See [Why the master key needs its own backup](master-key.md).

### Does an API key have more power than the person who made it?

No. A key can never hold more permissions than its creator, and it stops working when its creator leaves the organization. See [Create and use API keys](api-keys.md).

### Is single sign-on safe to require?

Yes, with care. Owners always keep their password and passkeys as a way in, so a broken provider cannot lock everyone out. Test the provider with a second account first. It was tested here only against a local test provider. See [People, roles and single sign-on](users-roles-and-sso.md).

## Backups and data

### What does a platform backup contain?

The control plane's database: users, projects, services, settings, the audit log and the encrypted secrets. It does not contain the master key, and it does not contain the data of your apps. See [Back up and restore the control plane](platform-backups.md).

### Are my apps' databases and volumes backed up too?

Only if you set up backups for them. Those are separate, encrypted, scheduled backups to a folder or S3 storage. See [Choose where backups are stored](backup-destinations.md) and [Backups and restore](../apps/backups-and-restore.md).

### How long does {{app}} keep its data?

Deployment logs are kept for 30 days by default, request totals for 7 days, and the list of recent requests holds the newest 20,000. The audit log is kept for ever, because deleting any entry would break its chain. See [Read the audit log](audit-log.md) and [Watch server health and web traffic](monitoring-and-requests.md).

### Where are the logs of {{app}} itself?

Open **Platform logs** under **Observe** in the dashboard, or read `docker compose logs control-plane` on the control server. Agents log to `journalctl -u wcws-agent`.

## Updates

### How do updates work, and can someone send me a fake one?

Releases are signed with an offline key, and your installation only accepts files that match that signature and are not older than the current version. A hacked download server cannot trick it. See [Updates, releases and signatures](updates-and-releases.md).

### Can I go back to an older version?

Only on the server, by a person with root access, using `wcws-updater` with `--allow-downgrade`. Database changes only move forward, so you may also have to restore the database backup taken before the update.

### Does updating cause downtime?

The dashboard is unavailable for a short time while the control plane restarts, usually under a minute. Your apps keep running. Update the control plane first, then the agents.

## Everyday questions

### Why is my deploy refused for using the latest tag?

Your policy blocks images without a pinned tag or digest. Pin a version, or relax the rule. See [Deployment policy](deployment-policy.md).

### Why did my uptime check not turn red right away?

A check must fail several times in a row (two retries by default) before it is called down. This avoids false alarms. See [Uptime checks and public status pages](uptime-and-status-pages.md).

### Can I change the name and the logo?

Yes, under **Settings**, **Branding**, from the first organization. See [Brand the console with your own name and logo](branding.md).

### Is there a public API?

There is an API that the dashboard itself uses, and you can call it with an API key. It has no separate stable reference. See [Create and use API keys](api-keys.md).

### How do I remove {{app}}?

See [Uninstall](../getting-started/uninstall.md). Take and verify a backup first.

## What you should see

- A short answer that links to the full guide for the topic.

## Common problems

- **Your question is not here.** Look in [Troubleshooting](troubleshooting.md), the [glossary](../getting-started/glossary.md), or the [concepts page](../getting-started/concepts.md).
