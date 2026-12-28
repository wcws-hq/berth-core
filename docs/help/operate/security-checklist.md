---

title: Security checklist for a fresh install
summary: Work through a short list of checks on the server, in the dashboard and on your app servers so a new installation starts out safe.
order: 160
tags: [security, hardening, checklist, production]
audience: intermediate
---

A new installation is reasonably safe by default. The control plane runs without access to the Docker socket, with a read-only file system and no extra privileges. This checklist covers what is left for you to do. Tick each box, and come back to the list every few months.

Where a step needs details, it links to the guide that explains it.

## What you need

- Root access to the control server (for the server part).
- The owner role in the dashboard (for the dashboard part).
- About an hour.

## 1. The control server

- [ ] **SSH uses keys only.** Turn off password logins and root logins, and limit SSH to your admin addresses.
- [ ] **Automatic security updates are on** for the operating system.
- [ ] **Only the right ports are open.** From the internet: 80 and 443 (the web interface and certificates) and 4443 (agents). SSH from your admin addresses. Nothing else. In particular, Postgres (5432) and the API port (4100) must never be published. `docker compose ps` should show no mapping for them.
- [ ] **Remember that Docker bypasses simple firewalls.** Docker adds its own network rules, so a rule in `ufw` or `firewalld` does not limit a published container port. Limit port 4443 to your agent addresses at your cloud firewall (or in the `DOCKER-USER` chain) when the agents have fixed addresses.
- [ ] **The settings file is private.** `/opt/wcws-control/.env` has mode 0600 and is not in any repository, chat or ticket. Never paste the output of `docker compose config`, because it prints secrets.
- [ ] **Containers keep their defaults.** If you wrote a `compose.override.yaml`, check that it did not remove the read-only file system, `cap_drop: ALL`, `no-new-privileges` or the resource limits.
- [ ] **Docker and the kernel are up to date.** Update {{app}} too. See [Updates, releases and signatures](updates-and-releases.md).

## 2. First sign-in

- [ ] **The setup link was used and is closed.** Setup closes for good once the owner account exists. If you copied the link into a chat, that is fine afterwards, because it no longer works. See [First login](../getting-started/first-login.md).
- [ ] **The owner has two-step sign-in.** Under **Settings**, **Account security**, set up an authenticator app or add a passkey. Save the recovery codes in a password manager.
- [ ] **HTTPS works.** Open **Settings**, **Web server** and read the checklist under **HTTPS and domain**. Each line shows whether it passed. If you tested with the Let's Encrypt staging certificate, switch back to the real one.

## 3. People and access

- [ ] **Few owners.** Two is a good number, so one person leaving does not lock you out. Everyone else gets Admin, Developer or Viewer. See [People, roles and single sign-on](users-roles-and-sso.md).
- [ ] **Admins and owners have two-step sign-in or a passkey.**
- [ ] **Single sign-on is set up** if your company has an identity provider. Consider **Require single sign-on** once you have tested it, and keep one owner with a working password as the emergency way in.
- [ ] **API keys are scoped and reviewed.** Each key has the fewest permissions that work and a short expiry. See [Create and use API keys](api-keys.md).
- [ ] **The audit log is checked.** Run **Verify chain** after restores and now and then. See [Read the audit log](audit-log.md).

## 4. Deployment policy

Open **Settings**, **Policy**. See [Deployment policy](deployment-policy.md).

- [ ] **Allowed registries** lists only the registries you use.
- [ ] **Block the latest tag** is on, so every deploy means a known version.
- [ ] **Scan images before rollout** and **Fail deployments on critical findings** are on, if your servers have the vulnerability scanner.
- [ ] **Published ports** stay off unless a service truly needs one. Ports you publish bypass the web proxy, and so have no HTTPS, passwords or redirects.
- [ ] **Allow local registries**, **Allow private notification targets**, **Allow private single sign-on providers**, **Allow private uptime probes from nodes** and **Allow private database import sources** are off, unless you need them. They exist to stop the control plane from being used to reach your internal network.

## 5. Backups and keys

- [ ] **Backups run on a schedule and are encrypted.** See [Back up and restore the control plane](platform-backups.md) and [Choose where backups are stored](backup-destinations.md).
- [ ] **Backups leave the server.** A backup on the same disk is not a backup.
- [ ] **The master key is stored separately, off the server,** and a second person knows where. See [Why the master key needs its own backup](master-key.md).
- [ ] **The organization backup key is copied** from **Backups**, **Encryption key** to a password manager.
- [ ] **A restore was tested** on a spare machine, with `wcws audit-verify` at the end.

## 6. Alerts

- [ ] A notification channel exists and was tested. See [Get alerts in Slack, email and more](notifications.md).
- [ ] A rule sends at least: Deployment failed, Backup failed, Node went offline and Certificate expiring.
- [ ] An outside uptime check watches `https://<your control address>/readyz`, which tests DNS, the certificate, the proxy and the API in one go.
- [ ] Disk use of the control server, Docker and the backups folder is watched, with an alert at 80 percent.

## 7. App servers and clusters

- [ ] **Treat each app server as fully controlled by {{app}} operators.** The agent user is in the `docker` group, which on Linux is the same as root.
- [ ] **One trust level per server.** Do not run unrelated teams or customers' code on the same Docker server. There is no network filtering between containers and your internal network or the cloud metadata address on Docker servers.
- [ ] **Builds from untrusted repositories only on a dedicated, throwaway server.** Enable build only there (`--enable-build`). Builds are not isolated beyond the container engine.
- [ ] **Kubernetes only in a cluster dedicated to {{app}}.** The agent's permissions reach every namespace. See [Connect a Kubernetes cluster](kubernetes-clusters.md).
- [ ] **Agent certificates are tracked.** They last 365 days and cannot be renewed in place. Put each server's enrollment date in your calendar. See [Add and manage a Docker server](docker-servers.md).

## Known limits you should be aware of

These are stated openly in the project's threat model:

- The master key on disk protects against a stolen database, not against someone with root on the control server.
- An agent can read the secrets of the services placed on its own server.
- Someone who can deploy a service can read its secrets by making it print them. The reveal permission is not a wall against deployers.
- Passkey sign-in and the Kubernetes add-server flow in the dashboard were not tested end to end in the original build. Single sign-on was tested against a local test provider only.
- The installer, agent package and compose stack were tried on a workstation, not on a real Linux server with Let's Encrypt. Do a trial with the staging certificate authority first.
- If the agent is stopped, the web proxy's access log grows without limit on that server.

## What you should see

- Every box ticked, or a written reason for each one you skipped.
- **Settings**, **Web server** shows its checks passing.

## Common problems

- **You are not sure whether a port is open.** From a machine outside your network, try `nc -vz control.example.com 5432`. It must fail.
- **You cannot reach Settings, Web server.** It needs the platform read permission, which owners and admins have.
