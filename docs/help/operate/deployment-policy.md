---

title: Deployment policy
summary: Use the Policy page to decide where images may come from, how strict deployments are, and which risky features (published ports, private network targets) are allowed.
order: 170
tags: [policy, security, registries, ports]
audience: intermediate
---

The policy is a set of organization-wide rules. They are checked every time someone deploys, on Docker and on Kubernetes. A rule that is switched off means the feature is not allowed. Most switches default to the safer choice.

## What you need

- To read the policy: the permission to read settings. To change it: the permission to update settings. Owners and admins have both.

## Open it

Open **Settings** and choose the **Policy** tab. Change what you need, then click **Save policy**. New deployments are checked against the saved policy immediately.

## Image sources

- **Allowed registries**: one host per line, with an optional port, for example `ghcr.io` and `registry.example.com:5000`. Leave it empty to allow any registry.
- **Block the latest tag**: images without a pinned tag or digest are rejected instead of only producing a warning. A digest is the exact fingerprint of an image, such as `@sha256:...`. Pinning means a deploy always means a known version.

## Runtime hardening

- **Allow the baseline security profile**: services run with the strictest ("restricted") profile by default. If an image cannot run that way, turn this on to let a project choose the weaker "baseline" profile.
- **Maximum replicas**: the most copies of a service anyone can run. Empty uses the platform maximum of 50.

## Build and scan

- **Build registry**: the host (and optional port) where builds from git push their images. It is used only when the app runs on a different server than the one that builds it, or on Kubernetes. On a single Docker server the image is built and run on that server and nothing is pushed. Credentials come from a registry entry with the same host. See [Connect a private image registry](registries.md).
- **Allow local registries**: lets registries on loopback, such as `localhost:5001`, be added and tested. Off by default, because it could be used to make the control plane send requests to internal systems.
- **Scan images before rollout**: every image is checked with the server's vulnerability scanner before it goes live.
- **Fail deployments on critical findings**: with scanning on, a CRITICAL vulnerability fails the deployment.

## Published ports

A published port opens a port on the server itself, next to the web proxy. Typical uses are a game server or a database that outside tools must reach. These ports bypass the proxy, so they get no HTTPS, no password protection and no redirects.

- **Allow published ports**: lets a service publish a TCP or UDP port. Off by default.
- **Allow publishing on all interfaces**: lets a port listen on every network the server is on. Without it, a port must bind a specific address such as `127.0.0.1`. Kubernetes NodePorts listen on every node address, so this must be on before a service can use one.
- **Allow privileged host ports**: lets a published port use a number below 1024. Ports reserved by the platform, such as the proxy and the agent connection, stay blocked either way.

On Kubernetes the host port is a NodePort and must be between 30000 and 32767.

A single server can narrow these rules further in its own agent settings. It can never widen them.

## Private targets

These stop the control plane from being used to reach your internal network.

- **Allow private notification targets**: lets Gotify, ntfy, SMTP and webhook channels point at loopback and LAN addresses. See [Get alerts in Slack, email and more](notifications.md).
- **Allow private single sign-on providers**: lets an identity provider such as a self-hosted Keycloak live on a private address, and be reached over plain http. See [People, roles and single sign-on](users-roles-and-sso.md).
- **Allow private uptime probes from nodes**: lets an uptime check that runs from a server reach private addresses of that server's network, even when it is not tied to a service on it. Checks tied to a service there can always do this. See [Uptime checks and public status pages](uptime-and-status-pages.md).
- **Allow private database import sources**: lets a database import read from a server on a loopback or private network address, for example an old database server in your own network. See [Move a database to {{app}}](../apps/move-a-database-to-berth.md).

Link-local and cloud metadata addresses stay blocked in every case.

## Domains and certificates

- **Base domain**: services get generated hostnames under this domain, for example `api.production.apps.example.com`. Use something like `apps.example.com`, and point a wildcard DNS record at your app server.
- **ACME contact email**: receives certificate expiry notices from Let's Encrypt, for example `ops@example.com`.

See [Add a domain](../apps/domains-and-https.md).

## Resource limits

Optional ceilings for one service, checked when it is saved and again by the server that runs it: **Maximum memory per replica (MiB)**, **Maximum CPU per replica (millicores)**, **Maximum volumes per service** and **Largest volume (GiB)**. They start empty, which means no limit, so an existing organization is unchanged. A service that asks for more is refused with a message that names the field. Docker does not enforce a volume's size itself, so the volume limit restricts what can be asked for, not what a volume can grow to.

## Shared host names

**Allow a longer path on a shared host** is off by default. A service that serves `app.example.com/login` while another service serves `app.example.com/` would take that part of the other one's traffic, because the longer path wins, so a new domain like that is refused. Turn the switch on if you set up path-split sites on purpose. Only new domains are checked: routes that already exist keep working. {{app}} does not check that you own a host name, and the refusal never says who holds the one it names.

## Extra networks

**Allow extra networks** lets a service name existing Docker networks to join, under **Configuration**, **Advanced**, **Extra networks**. It is off by default, because a shared network connects the service to everything else attached to it.

Some names can never be joined, whatever this switch says: any name that starts with `wcws-` (the networks {{app}} creates for each environment and the edge proxy) and the `bridge`, `host` and `none` networks. The server checks this again before it joins a network. Kubernetes servers do not support extra networks and refuse the setting.

## Image updates

**Check for image updates** is on by default. Once a day {{app}} asks each registry whether the tag of a service or database that runs a prebuilt image now points at a different image. Nothing is pulled until someone clicks **Update now**. Turn the switch off to stop the daily check. **Check for updates** on a service or database page still works. See [Deploy from a container image](../apps/deploy-from-an-image.md#check-for-image-updates).

## Scan images for vulnerabilities

**Scan images for vulnerabilities** is off by default. When it is on, once a week {{app}} scans the image of each running service for known vulnerabilities, on the server that runs it. The scanner image is about 264 MB and its database cache about 1.7 GB on each server, and the first scan downloads them. You can always scan one service by hand with **Scan now** in the **Security** panel, whatever this switch says. A scan never changes the service. See [Deploy from a container image](../apps/deploy-from-an-image.md#scan-the-image-for-vulnerabilities).

## What you should see

- A confirmation after **Save policy**.
- A deploy that breaks a rule fails with a message that names the rule, before anything runs.

## Common problems

- **A deploy is refused because of the registry or the `latest` tag.** Add the registry to **Allowed registries**, pin a version, or relax the rule.
- **A published port is refused.** Check **Allow published ports**, and on Kubernetes also **Allow publishing on all interfaces** and a port from 30000 to 32767.
- **A notification or SSO target on your network is refused.** Turn on the matching private target switch.
- **You cannot change the policy.** You lack the permission to update settings.
