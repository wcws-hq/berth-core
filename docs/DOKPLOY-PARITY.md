# Dokploy parity

Derived from Dokploy's router list (`apps/dokploy/server/api/routers`) and utils at the commit we studied.

## Already built
Projects and environments, applications (image or git, Dockerfile, static, Nixpacks), databases (Postgres, MySQL, MariaDB, MongoDB,
Redis), templates, domains and HTTPS (ACME), environment variables and secrets, registries, git providers (GitHub, GitLab, Gitea,
Bitbucket) with webhooks, preview deployments, rollbacks, deployment history and live logs, metrics, browser terminal, database
backups to S3 or local with encryption and schedules, restore, servers and clusters, RBAC with custom roles, API keys, audit log,
notifications (Slack, Discord, Telegram, Microsoft Teams, email, Gotify, ntfy and signed webhooks, with event rules, retries and
delivery history), schedules (per-service cron jobs that run a command inside the workload, with run history), redirects, basic auth,
custom TLS certificates (with expiry notifications), published ports and config file mounts (all structured fields, see ARCHITECTURE 6a),
Kubernetes (Dokploy has none), compose stacks (paste or git, build services mapped to git sources, redeploy with prune), project export and import,
project tags, service and environment clone, move to another node, Dockerfile build target and webhook watch paths.

## Recently added
| Dokploy feature | Our design | Status |
|---|---|---|
| Docker management (containers, images, volumes, disk, prune) and cleanup schedules | typed node operations, destructive actions limited to Berth-labelled resources; a dry-run preview comes before every real prune and unused volumes need a typed confirmation | done: API, agent, drivers and the Server `Resources` and `Cleanup` tabs (Kubernetes clusters get a namespace, pod and volume claim summary) |
| Volume backups | volume tar, age-encrypted, same destinations, schedules, retention, events and key-prefix checks as database backups; restore needs the service stopped or its name as `confirm` | done: API, agent, the service Backups tab and the org Backups pages (kind filter, schedules, run now, restore with an overwrite warning, live status) |
| Zip upload deployments ("drop") | `POST /api/uploads` (streamed, 200 MiB, validated with `@wcws/archive`), `upload` source, build node fetches over mTLS with a node-bound single-purpose grant | done: API, gateway, pipeline, the `Upload` source option with drag and drop, progress and archive preview, and the Uploads page under Settings. Project export leaves upload services out and warns |
| Monitoring, Requests, Docker and Web Server pages | server-wide dashboard with network counters and alert-limit lines, Traefik access log viewer (Docker file tail, Kubernetes pod log tail, no query strings or headers stored, per-service aggregates and a bounded ring), a top-level Docker page, instance info with an HTTPS checklist and age-encrypted platform backups | done: protocol, agents, drivers, API, UI and tests. Not exercised against a real Docker engine or Kubernetes cluster in this build |
| Production install of the control plane | amd64 image tarball, compose file, agent tarball with systemd unit, operations guide | done |
| Progressive delivery judged by real traffic (a differentiator, Dokploy has no equivalent) | `strategy.slo`: stepped canary (5, 25, 50 percent by default) promoted or rolled back from the live 5xx rate and p95 latency of canary versus stable, measured from the access records the platform already collects; manual promote and abort, events, audit, resume after an API restart | done: spec, policy, both drivers, agent ops, decision loop, API, Strategy form fields and the deployment canary panel. Not exercised against a real Docker engine or Kubernetes cluster in this build |
| Uptime monitoring and public status pages (a differentiator, Dokploy has none) | http, tcp and tls-expiry checks from the control plane or from a node, hysteresis states, automatic and manual incidents, maintenance windows, 24h to 90d uptime, notification events, unpublished-by-default public pages with JSON and Atom feeds that expose only a display name and a state | done: API, agent op, scheduler, public endpoints and tests. The web console pages (checks, incidents, maintenance, status page editor, service Uptime tab) and the public page route are not built yet |

## DNS challenges, SSO and branding
| Feature | Our design | Status |
|---|---|---|
| Wildcard domains and DNS-01 certificates | `dnsProvider` credentials (Cloudflare, Route 53 with a SigV4 signer, DigitalOcean, Hetzner) stored as one envelope per row and never returned; one `dns-<kind>` Traefik resolver per kind, credentials only in the proxy container environment; wildcard hosts render as an anchored `HostRegexp` with `tls.domains` and low router priority; Kubernetes accepts only custom certificates | done: shared rules, runtime-docker, API (CRUD, test through safe-fetch, in-use guard, preflight, node prepare), tests. Web: only the policy toggle exists; the DNS providers page and the wildcard and provider fields of the service Domains form are not built |
| OpenID Connect sign-in | own client (discovery with exact issuer match, PKCE S256, state and nonce, token endpoint host pinned, asymmetric ID token signatures only), Better Auth plugin for `/sso/start` and `/sso/callback`, role mapping (never owner), exact domain allowlist, verified email only, never linked to an existing account by email | done: API, enforcement hook, audit, tests, login buttons. Provider and enforce settings page and the account linking section are not built (use the API) |
| Enforce single sign-on | session-creation gate: password, passkey and second-factor sessions refused for non-owners of an enforcing organization; owners of any organization keep their password | done: API and tests |
| White-label branding | public `branding.get` (cacheable alone), validated settings, contrast-checked accent, logo and favicon upload (PNG, JPEG, WebP, sanitized SVG, 256 KiB) served with fixed type, nosniff and `default-src 'none'`, hide powered-by | done: API, tests, settings page with live preview, sign-in page and shell |

## Deliberately not copied (and why)
- **Docker Swarm and Swarm cluster management:** replaced by Kubernetes.
- **SSH into servers, SSH keys for server management, server security audit (fail2ban/ufw over SSH):** the agent model removes the need
  for the control plane to hold SSH access to nodes.
- **Raw Traefik config editor and web-server file editor:** arbitrary proxy config is a cross-tenant injection surface. Redirects,
  basic auth, certificates and ports are covered by structured, validated fields instead.
- **Docker socket mounting, `ssh://` or `git@` repository URLs:** conflict with the security invariants (HTTPS tokens only).
- **Stripe billing, telemetry providers, AI template generation, external vault providers, libSQL:** not part of a self-hosted core
  (envelope-encrypted secrets are built in).
- **Paketo and Heroku buildpacks, Railpack:** need the Docker socket or unverified toolchains; Dockerfile, static, Nixpacks and zip
  upload are supported.
- **SCIM:** not built. Single sign-on is (see above), provisioning happens at first sign-in only.
- **Autoscaling and scale to zero:** built beyond Dokploy. Auto mode scales on CPU, memory and requests per replica with cooldowns;
  sleep puts idle Docker services to zero and wakes them on the first request (ARCHITECTURE 8c). Kubernetes nodes autoscale but
  cannot sleep.
