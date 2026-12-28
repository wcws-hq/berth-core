---

title: Troubleshooting
summary: Find your symptom, such as a server showing offline, a stuck deploy or a domain marked not secure, and follow the steps to fix it.
order: 190
tags: [troubleshooting, problems, offline, deploy, certificate, login, disk]
audience: beginner
---

When something goes wrong, start with the symptom you can see and follow the steps under it. Most problems have a short list of likely causes, and the first few steps usually find the right one.

Some steps use commands on the control server. They all run in the install folder, `/opt/wcws-control`, where {{app}} was installed. The commands use `docker compose`, which reads the settings in that folder.

## What you need

- For the dashboard steps: a signed-in account.
- For the command steps: SSH access to the server in question, and `sudo` where shown.

## First look, for any problem

On the control server:

```bash
cd /opt/wcws-control
docker compose ps
docker compose logs --tail 100 control-plane
curl -s https://control.example.com/readyz
```

Replace `control.example.com` with your own address. All three services (`postgres`, `control-plane`, `traefik`) should show `healthy`. The `/readyz` answer names the failing part, for example `database: down`.

## A server shows offline

**What you see:** In **Servers and Clusters** a server has the status **Offline**, and deployments to it fail with a "node offline" message. A server that was never connected says **Waiting for first connection**. A server that was removed on purpose says **Revoked**.

**Good to know first:** Your apps keep running while the agent is down. Only control is lost: no deploys, no restarts from the dashboard.

On the server itself:

1. Is the agent running?

   ```bash
   systemctl status wcws-agent
   journalctl -u wcws-agent -n 100
   ```

2. If it is stopped, start it with `sudo systemctl restart wcws-agent`. If it keeps crashing, read the log for `unhandled error, exiting` or a Docker error. Check that `docker info` works as the agent user.
3. If it runs but is not connected, check that the server can reach the control plane on port 4443:

   ```bash
   openssl s_client -connect control.example.com:4443 </dev/null
   ```

   A firewall rule or a DNS change is the usual cause. The agent retries with growing waits, up to once a minute, so it reconnects by itself once the path is open again.
4. Check the certificate of the agent:

   ```bash
   sudo -u wcws-agent /opt/wcws-agent/bin/wcws-agent status --data-dir /var/lib/wcws-agent
   ```

   It prints the days left. Agent certificates last 365 days. An expired one cannot connect. Re-enroll the server with a new token. See [Add and manage a Docker server](docker-servers.md#agent-certificate-renew-once-a-year).
5. If you changed the domain of the control plane, remember that agents keep the old address from the time they enrolled. Keep the old name working, or enroll them again.
6. Check that the clock of the server is correct.

If the status says **Revoked**, someone revoked it in {{app}}. A revoked server stays refused even with a valid certificate. Enroll the machine again with a new token.

## A deploy is stuck

**What you see:** A deployment stays in Queued, Building or Deploying for much longer than usual.

1. **Queued.** Only one deployment per service runs at a time. Open **Deployments** and look for an older one that is still active for the same service. Open it and click **Cancel deployment**.
2. **Building or deploying with no new log lines.** Open the deployment and watch the live log. No output for minutes usually means the server is offline (see the section above) or the build is waiting on the network. Cancel and try again.
3. **The control plane restarted during the deploy.** Deployments that were running are marked failed with "Interrupted: the control plane restarted". The server may have finished the rollout anyway, so look at the service status first, then deploy again.
4. Still stuck after you cancelled? Restart the control plane. Nothing is lost, because the state is in the database:

   ```bash
   cd /opt/wcws-control
   docker compose restart control-plane
   ```

5. Open `/readyz` in your browser. If it names `deploy-engine` as failing, a restart is the fix.

Common reasons a deploy fails quickly instead of hanging: the image tag does not exist, the registry login is wrong, a policy rule refused it, or a health check never passed. The log says which. See [Deployment policy](deployment-policy.md) and [Connect a private image registry](registries.md).

## A domain shows "Not secure"

**What you see:** The browser shows a warning, "Not secure", or a certificate error when you open your domain.

A certificate is the digital document that lets a browser trust a site. {{app}} gets free ones from Let's Encrypt automatically. Let's Encrypt first checks that you control the domain, and it does that by visiting your site on port 80.

Check these in order:

1. **Wait a minute.** A certificate is requested after the domain is deployed. The first one can take up to a minute.
2. **DNS points to the right place.** The domain's `A` record must point at the **app server** that runs the service, not at the control server. Check with `dig +short shop.example.com`. A DNS change can take a while to spread.
3. **Ports 80 and 443 are open** to the internet on the app server, and nothing else listens on them. The edge proxy needs both. Open the server page and read the **Edge proxy** section.
4. **A wildcard domain.** Let's Encrypt only issues wildcard certificates through a DNS challenge. Pick a DNS provider for the domain or upload your own certificate. See [Cloudflare and other DNS providers](../apps/cloudflare-and-dns-providers.md) and [Custom certificates](../apps/custom-certificates.md).
5. **Something sits in front of the server** (a CDN or another proxy). It can intercept the check on port 80. Use the DNS challenge instead, or turn the proxy off for the check.
6. **A custom certificate has expired.** Upload the new one, select it on the domain and deploy. {{app}} sends a **Certificate expiring** notification at 30, 14, 7, 3, 1 and 0 days if you set up a rule for it.
7. **Too many attempts.** Let's Encrypt limits how often certificates can be requested. Fix the cause, then wait before you try again.
8. **Kubernetes.** The certificate settings live in the ingress controller, not per service. Use a custom certificate for wildcard domains.

You can look at the certificate a site serves:

```bash
echo | openssl s_client -connect shop.example.com:443 -servername shop.example.com 2>/dev/null | openssl x509 -noout -issuer -dates
```

If the issuer says "(STAGING)", a test certificate authority was used. Browsers never trust those.

**The {{app}} dashboard address itself shows "Not secure".** That certificate comes from Traefik on the control server. Check `docker compose logs traefik | grep -i acme`. Typical causes are port 80 blocked, DNS no longer pointing at the control server, the rate limit, or `WCWS_ACME_CA_SERVER` in `.env` still pointing at the staging authority. Fix the cause and run `docker compose restart traefik`. To leave staging, follow the steps in [Install on a server](../getting-started/install-on-a-server.md).

See also [Add a domain](../apps/domains-and-https.md).

## I cannot log in

**What you see:** The sign-in page refuses you, or does not load.

1. **The page says it cannot reach the control plane.** The API is down. Run the first-look commands above.
2. **"Too many failed sign-in attempts. Try again later."** Only wrong passwords count, never correct ones. After 10 failures for one account from one address, that address is refused for 15 minutes; one address that fails for many accounts is refused after 40; and when an account collects 30 failures within an hour from all addresses together, every address that has not signed in as that account during the last 30 days is refused until the hour is over (the ceiling is written to the audit log as `auth.login_ceiling`). An address you signed in from before keeps working under its own limits, so someone guessing from elsewhere does not lock you out. If you are the owner and you are refused from a new address while such an attack is going on, the way back is to wait an hour, to sign in from a place you have signed in from before (your usual computer or network), or to ask the person who runs the server to restart the control plane, which clears the counters.
3. **Wrong password.** Passwords are at least 12 characters and case sensitive. Check caps lock and your password manager.
4. **The six digit code is refused.** Check that the clock of your phone is set automatically. After five wrong codes the account is locked for 15 minutes. You can use one of your recovery codes instead, which work once each.
5. **Your organization requires single sign-on.** Use the **Continue with** button. Passwords stop working for everyone except owners. Read the message shown after a failed attempt: it says if your email domain is not allowed, your email is not verified by the provider, or you were removed from the organization.
6. **You were invited but the link fails.** Invite links work once and expire after seven days. Ask for a new one.
7. **Sign-in seems to work but you land on the sign-in page again.** Sessions last seven days. Use exactly the address {{app}} was installed with (for example `https://control.example.com`), because the dashboard only accepts requests that come from that address, and its cookies are only sent over https.

### I forgot my password

{{app}} does not send email, so there is no reset link in your inbox. Instead, someone who can reach the account creates a one time reset link and gives it to you. You open it and choose a new password.

1. **Ask an owner or admin of your organization.** They open **Settings**, **Members**, click the key icon on your row (**Create reset link**), confirm, and copy the link. They give it to you in a private message or in person.
2. **Open the link.** It goes to a page where you choose a new password of at least 12 characters and type it twice. The link works once and expires after 30 minutes. Opening it with a wrong or old link shows the same plain message, so ask for a new one.
3. **Sign in with the new password.** Saving signs you out on every device. Two-factor authentication and passkeys stay as they were.

If you are the only owner, or the person who could help is not available, whoever runs the control server can print a link from a terminal on that server. Run this in the folder where {{app}} is installed:

```bash
docker compose exec control-plane wcws reset-password --email you@example.com
```

The command prints the link, and a short note about it, on the terminal. It works for owners too. A new link replaces any older one for the same account.

Good to know:

- You can also sign in with a passkey or single sign-on if you set one up. A passkey does not need the password.
- Admins cannot create a link for an owner, and nobody can create one for their own account from the Members page. If you are signed in and know your password, use **Settings**, **Account security**, **Change password** instead.
- An account that only signs in through single sign-on has no password, so there is nothing to reset. Fix the problem at the identity provider.
- Every link created, used or refused is written to the audit log. The log never contains the link or the password.

Prevention costs a few minutes: keep two owners, add a passkey to each, and store passwords in a password manager.

### I lost my phone and my recovery codes

Two-factor authentication stops anyone who has only the password, so an admin cannot switch it off from the dashboard. The person who runs the control server can, with one command. It asks you to confirm with `--yes` because the account then signs in with its password alone until you set up two-factor again:

```bash
docker compose exec control-plane wcws reset-2fa --email you@example.com --yes
```

Your password and passkeys are not changed. Sign in, then open **Settings**, **Account security** and turn two-factor on again with your new phone. Save the new recovery codes. If you also forgot the password, create a reset link first (see above). Resetting a password never turns two-factor off.

### I locked everybody out by requiring single sign-on

Sign in as an owner with a password or passkey. Owners are exempt. Then open **Settings**, **Single sign-on** and switch off **Require single sign-on**.

## Disk is full

**What you see:** Deployments fail, builds fail, the dashboard shows database errors, or `df -h` shows 100 percent.

### On the control server

1. See what is big:

   ```bash
   df -h
   docker system df
   du -sh /opt/wcws-control/backups
   ```

2. Cheapest first: old files in `/opt/wcws-control/backups` (keep the newest and everything you have copied off the server), unused Docker images (`docker image prune`), and old container logs.
3. The biggest tables in the database are normally deployment logs, request logs and metric samples. Shorten `WCWS_RETENTION_DEPLOYMENT_LOG_DAYS` in `/opt/wcws-control/.env` (the default is 30 days), then run `docker compose up -d`. The cleanup runs in chunks within the hour. The space only goes back to the operating system after a `VACUUM FULL` (which locks the table) or a dump and restore.
4. **Never delete anything by hand inside the `pgdata` or `data` volumes.** The audit log is never trimmed.
5. If the database stopped because the disk was full, fix the space and then run `docker compose restart postgres`. The control plane reconnects by itself.

### On an app server

Open the server, then the **Cleanup** tab, preview and run a cleanup, and set up a weekly one. See [Free disk space on a server](disk-cleanup.md). Check too whether the web proxy's access log has grown while the agent was stopped.

## I forgot the setup link

**What you see:** You finished the install but did not save the first-run link, or the setup page says "Setup link needed" or "That setup token was not accepted".

The link has the form `https://control.example.com/setup#token=...`. The part after the `#` is the one-time token, so the whole link is needed.

Print it again on the control server:

```bash
cd /opt/wcws-control
docker compose exec control-plane wcws setup-token
```

Open the new link. A new token replaces an old one.

If it prints "Setup is already complete; there is no setup token", someone already created the owner account. Setup is closed for good. Sign in instead, or ask an owner for an invitation. See [First login](../getting-started/first-login.md).

## The dashboard is down or shows database errors

1. `curl -s https://control.example.com/readyz`. A 503 with `database: down` means the database is not reachable.
2. `docker compose ps postgres` and `docker compose logs --tail 100 postgres`. A full disk is the usual cause (see above).
3. You do not need to restart the control plane after the database is back. If it was started while the database was down, it waited 60 seconds and then exited with "cannot reach PostgreSQL". Start it with `docker compose up -d`.
4. "password authentication failed" after you changed `WCWS_DB_PASSWORD` in `.env`: the database still has the old password. Put the old value back, or change the password inside Postgres first.
5. "database schema is newer than this build": an older release was started on a database that a newer one already migrated. Start the newer release, or restore the dump from before the upgrade. See [Back up and restore the control plane](platform-backups.md).
6. Corruption or a lost volume: restore the latest backup.

## A secret or login stopped working after a restore

The master key does not match the database. If you cannot find the right key, see below.

## I lost the master key

The master key opens every stored secret: registry and Git logins, secret values, backup destinations, DNS and SSO credentials.

1. Look for a copy: your offline copy, `wcws-masterkey-*.json` or `.age` files from `backup-db.sh`, or a `WCWS_SECRET_KEY` value in a password manager. The file lives at `/data/keys/master.keys.json` in the control plane's data volume.
2. If you find it, put it back (step 4 of the restore in [Back up and restore the control plane](platform-backups.md)), set it to mode 600, run `docker compose restart control-plane`, then `docker compose exec control-plane wcws doctor`.
3. If it is gone, the encrypted values cannot be recovered. Users, projects, services and history are intact, but every secret, registry login, Git token, backup destination, DNS credential and SSO secret must be entered again, and every server must be enrolled again. Start the control plane with an empty keys folder to get a new key, and back it up at once. See [Why the master key needs its own backup](master-key.md).

## A certificate is about to expire

- **The dashboard certificate.** It renews itself about 30 days before it expires. If it does not, see "The dashboard address itself shows Not secure" above.
- **The connection certificate on port 4443.** The control plane renews it. Agents trust the certificate authority, not the single certificate, so nothing is needed on the servers.
- **Agent certificates.** 365 days, not renewable in place. Re-enroll before they expire.
- **Custom certificates.** Upload a new one and deploy. Set up a notification rule for **Certificate expiring**.

## An update failed

Open **Settings**, **Updates**, and read the **Progress** block, or run `sudo wcws-updater status`. The state is one of: failed (nothing changed, and the message says why), rolled back (the new version was not healthy and the old one is running again) or healthy. Read `journalctl -u wcws-updater -n 100`. See [Updates, releases and signatures](updates-and-releases.md).

If the dashboard is unreachable after a failed rollback, run `sudo wcws-updater rollback --yes`.

## Notifications do not arrive, or pushes do not deploy

- Notifications: check **Settings**, **Notifications**, **Delivery history**. See [Get alerts in Slack, email and more](notifications.md).
- Git pushes: check the **Deliveries** tab of the Git provider. See [Connect GitHub, GitLab or another Git host](git-providers-and-webhooks.md).

## After any incident

Run `docker compose exec control-plane wcws doctor` and `docker compose exec control-plane wcws audit-verify`. Write down what happened, and add the alert that would have caught it sooner. See [Security checklist for a fresh install](security-checklist.md).

## What you should see

- After a fix, the server shows **Online**, the deployment finishes, the browser shows a padlock, or the sign-in works.
- `/readyz` returns `200`.

## Common problems

- **You still cannot solve it.** Collect the request id from the error in the dashboard, the last 100 lines of `docker compose logs control-plane`, and the time it happened. The request id ties the message in the dashboard to lines in the log. Secrets are hidden in the logs by key name, but do not paste logs in public places anyway.
