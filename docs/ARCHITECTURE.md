# Berth: architecture contract

A self-hosted deployment platform (Dokploy / Vercel class) that runs workloads on Docker
nodes or Kubernetes clusters from one app definition. Security rules below are CI-enforced.

## 1. Repo layout and ownership

```
apps/api        control plane: tRPC + REST, auth, deploy engine, agent gateway, serves apps/web build
apps/agent      runs on every node/cluster, outbound mTLS to the gateway, executes signed ops
apps/web        Vite + React SPA (OLED design system)
apps/cli        admin CLI (enroll tokens, doctor)
packages/shared      zod contracts: ServiceSpec, policy, permissions, agent protocol, errors, ids   [DONE]
packages/logger      pino + module loggers + ring buffer + redaction + rotating files              [DONE]
packages/crypto      envelope encryption, Ed25519 command signing, internal CA, hash chain         [DONE]
packages/runtime     Runtime interface + naming/labels                                              [DONE]
packages/runtime-docker   Docker Engine driver (dockerode) + edge proxy (Traefik, file provider)
packages/runtime-k8s      Kubernetes driver (@kubernetes/client-node) + kind dev cluster scripts
packages/builder     git clone, image build, push, scan (runs inside the agent)
packages/templates   vendored one-click templates (Dokploy/templates, MIT) -> ServiceSpec[]
packages/db          drizzle schema + migrations (Postgres)
```

Internal packages export TypeScript source (`"exports": {".": "./src/index.ts"}`); no build step
for libraries. Apps are bundled with esbuild for production (`scripts/build.mjs`).

## 2. Hard rules (enforced by `scripts/check-invariants.mjs` and tests)

1. **No shell strings.** Never `exec`, `execSync`, `spawn(..., {shell:true})`, or `sh -c` built from data.
   Use `execFile`/`spawn` with an argv array, or the Docker/Kubernetes APIs. Exception list: none.
2. **No Docker socket mounts** in any container we create (Traefik uses the file provider).
3. **No plaintext credentials at rest.** Every secret column stores a `wenv1.*` envelope from `@wcws/crypto`
   with an AAD context like `table.column:<rowId>`. Decrypt failure is an error, never a fallback.
4. **Every tRPC procedure declares `meta.perm`** (a `[resource, action]` from `@wcws/shared`) or an explicit
   `meta.public`/`meta.authenticated`. A middleware rejects procedures without meta (fail closed) and a test
   enumerates the router to prove it. Org scoping is applied in the procedure base, not per call site.
5. **Audit every mutation** through `audit.record()` (hash-chained). Secret reveal and terminal open are audited.
6. **No dead routes/exports.** `knip` and the route-wiring test run in `pnpm gate`.
7. **Logs:** use `getLogger("<module>")` only. Never `console.*` outside CLI output. Never log secrets (the
   logger redacts known keys; do not rely on it for free text, call `scrubString`).
8. No `any`, no `@ts-ignore`, no non-null `!`. Biome must pass.
9. Validate all external input with zod at the boundary. Paginate every list (`limit` max 200, cursor).
10. Every module has tests, including failure paths. Integration tests that need Docker or kind skip with a
    clear message when the engine is absent (`describe.skipIf`), and run for real in `pnpm gate:integration`.

## 3. Process topology (dev on a Mac)

| Process | Bind | Notes |
|---|---|---|
| Postgres (docker compose) | 127.0.0.1:54329 | `deploy/compose.dev.yml`; password generated into `data/.env` |
| API + UI | 127.0.0.1:4100 | `/` SPA, `/api/trpc`, `/api/auth/*`, `/hooks/*`, `/healthz`, `/readyz`, `/ws/terminal` |
| Agent gateway | 127.0.0.1:4443 (TLS) | `/agent/enroll` token auth, `/agent/connect` mTLS WebSocket |
| Edge proxy (Traefik, started by agent) | 127.0.0.1:8088 / 8443 | file provider only; `*.localhost` domains |
| Local registry | 127.0.0.1:5001 | `registry:2`, used by builds and kind |
| kind cluster `wcws-dev` | kubeconfig `data/kind/kubeconfig` | never touches `~/.kube/config`; ingress on 127.0.0.1:8090 |

Do not use ports 3000, 5432, 8080 (used by other projects on this machine).

Data directory `data/` (gitignored): `keys/` (master keyring, 0600), `logs/`, `agent/` (agent cert and key, 0600),
`traefik/` (edge dynamic config), `backups/`, `kind/`.

## 4. Agent trust model

```
join token = "wcws_join_v1." + base64url(JSON{gateway, enrollUrl, caSha256, secret})   (15 min, single use, hash stored)
1. admin creates token (audited)            2. agent pins the CA by caSha256 from the token
3. agent POSTs {secret, csrPem, hostname, runtime} to /agent/enroll over TLS validated against the pinned CA
4. control plane signs the CSR (CN=agentId, URI SAN spiffe://wcws/agent/<agentId>, clientAuth, 365 days; there is no renewal yet, so re-enroll a node before its certificate expires)
   returns {agentId, certPem, caPem, commandSigningPublicKeyPem, gatewayUrl}
5. agent opens WSS /agent/connect with the client cert; gateway requires a CA-signed cert and maps cert -> node row
   (revoked/deleted nodes are rejected even with a valid cert)
6. every command is a SignedCommand (Ed25519, 60 s TTL, nonce, agentId binding). The agent verifies the signature,
   agentId, expiry and replay before acting. Anything that fails verification is dropped and logged.
7. The agent re-validates DesiredWorkload with `evaluateWorkloadPolicy` locally (defence in depth).
```

Secrets only travel inside signed `workload.apply` payloads over mTLS, are written as Docker env / Kubernetes
`Secret` objects, and are never logged or persisted by the agent.

## 5. Deploy engine (API)

`service.deploy` creates an immutable `service_revision` (spec snapshot, image digest later) and a `deployment`
row (`queued`). An in-process worker (DB-backed queue, `FOR UPDATE SKIP LOCKED`, one active deployment per
service, resumes after restart) runs:

`queued -> building (git sources) -> pushing -> scanning (if enabled) -> deploying -> healthcheck -> succeeded`

Failures end in `failed`; when `strategy.autoRollback` and a previous revision exists the runtime keeps/restores it and
the deployment ends `rolled_back`. Every step appends to `deployment_log` (line, ts, stream). Rollback = apply an
older revision. Preview deployments: a git webhook (HMAC verified, idempotent by delivery id) for a pull request
creates an ephemeral service named `<service>-pr-<n>` with domain `pr-<n>.<service domain>`.

## 6. Runtime behaviour both drivers must match

- Naming/labels from `@wcws/runtime` (`scopeName`, `containerName`, `LABELS`).
- Security defaults from `spec.security`: non-root user, no privilege escalation, drop ALL capabilities then add
  allowed ones, memory/CPU limits, pids limit, no host mounts, no privileged mode, named volumes only.
- Strategies: `recreate`, `rolling` (start new, wait healthy, then stop old), `bluegreen` (new set healthy, switch
  routing, drain old), `canary` (weighted routing, `canaryPercent`, promote after `healthGateSec`).
  Failed health gate -> rollback when `autoRollback`.
- **Progressive delivery (`strategy.slo`, canary only, off by default).** `apply` runs in hold mode: the canary starts
  next to the stable revision (Docker: the full replica set, Kubernetes: a canary Deployment sized for the largest
  step), passes its health gate, gets routing at 0 percent and `apply` returns without ever promoting. The deploy
  engine (`modules/deploy/canary.ts`, the only place that decides) then drives three agent ops:
  `workload.canary.setWeight` (Docker rewrites the Traefik dynamic file atomically, Kubernetes patches the weighted
  `TraefikService`), `workload.canary.promote` (everything to the canary, drain and remove the old revision; on
  Kubernetes the stable Deployment is rolled to the canary's template) and `workload.canary.abort` (everything back
  to stable, canary removed, safe to repeat). For each step it sets the weight, observes `observeSec`, evaluates
  canary against stable over the same window (the first 10 seconds after a weight change and the newest 5 seconds
  of ingest lag are ignored) and advances, extends (up to three times), promotes or aborts. A proven breach (at
  least `minRequests` canary requests) aborts at once. Error rate counts 5xx only; p95 is exact from `request_log`.
  Traffic is attributed because Traefik backends carry the revision (Docker `<svc>-canary-<tag>` and
  `<svc>-stable-<tag>`, Kubernetes Service `<name>-canary-<tag>`); the requests module reads the leg from the
  logged backend name, scoped to the node's organization and services, into `request_log.variant` and `revision`.
  The state and the evaluation table live in `deployment.canary`. Manual `deployment.promoteCanary` and
  `abortCanary` (deployment:rollback or service:deploy, audited) write a request the loop acts on at its next
  look; cancel rolls the canary back and ends `cancelled`; any abort ends `rolled_back` with the reason in the
  deployment log. One deployment per service is in flight, so a canary blocks other deploys of the service,
  which queue. Events `canary.step`, `canary.promoted`, `canary.aborted` go to the notification bus.
  **Restart policy:** an API restart resumes an undecided canary from its stored state (weight and step clock
  are re-asserted on the node, the node gets five minutes to reconnect). If the node does not return, the
  deployment ends `failed` and the canary stays at its last weight until the next deploy replaces it. A stopping
  API leaves the canary running and does not roll it back.
- Health: `spec.health`; default is "container running for 5 s" when absent.
- Ingress: Traefik. Docker: dynamic file written by the agent into a directory mounted read-only into the proxy.
  Kubernetes: Traefik installed by Helm, `Ingress` objects (or `IngressRoute` for weights).
- `exposure: internal` means no router/ingress and (K8s) ClusterIP only.

### Kubernetes hardening (per project environment namespace)

Pod Security Admission labels `enforce=<profile>` + `audit/warn=restricted`; `default-deny` NetworkPolicy for ingress
and egress with explicit allows (same-namespace, ingress controller namespace, DNS, and internet egress); ResourceQuota
and LimitRange; per-workload ServiceAccount with `automountServiceAccountToken: false`; `seccompProfile: RuntimeDefault`;
secrets as `Secret` objects referenced via `envFrom`; images referenced by digest when known.
The agent's ServiceAccount permissions are the minimum set (documented in `deploy/k8s/agent-rbac.yaml`).

### 6a. Routing, certificates, published ports and config files

All of these are structured spec fields. There is no way to hand raw proxy configuration to a node; every value is validated with a
strict character set in `@wcws/shared` (`routing.ts`, `ports.ts`, `config-mounts.ts`, `policy.ts`) and rendered through serialized
YAML or objects, never string concatenation. Both drivers call `evaluateDesiredWorkload` before they touch the engine, so a
workload the control plane should have refused is refused again on the node.

- **Redirects** (`redirects`, `wwwRedirect`): `effectiveRedirects()` expands them into concrete host plus path-prefix rules with a
  literal target URL (http or https, no credentials, no `$`, no fragment). Docker renders a Traefik `redirectRegex` whose regex is
  built only from escaped literals; Kubernetes renders a `Middleware` plus one Ingress per rule. Redirect routers win over ordinary
  routers (priority) and never carry basic auth. Redirect loops are found with a strongly connected components pass and reported on
  the field. A host a redirect claims cannot be served or redirected by another service (`DOMAIN_REDIRECTED_BY_OTHER`,
  `REDIRECT_HOST_IN_USE`), so a redirect cannot hijack another tenant's host.
- **Basic auth** (`basicAuth.users[]` with `secretName`): the passwords are environment secrets. At deploy time the control plane hashes
  each one with bcrypt (cost 10, 8 to 72 bytes) and sends only the hashes in `DesiredWorkload.basicAuth`. Docker uses a `basicAuth`
  middleware; Kubernetes a `Middleware` that references an Opaque Secret with an htpasswd `users` key.
- **Custom certificates** (`certificate` table, `domains[].certificateId`): the chain and the private key are envelope encrypted
  (`certificate.chain`, `certificate.private_key`). Upload validates the chain order, key strength (RSA at least 2048 bits, EC P-256 or
  larger), that the key matches the leaf and that it has not expired. Lists never return chain or key; `certificate.revealKey` is the
  only way out and is audited before the key is decrypted. Delete is refused while a service uses it. The pipeline delivers the
  decrypted pair in `DesiredWorkload.certificates` inside the signed apply command. Docker: the agent writes certificate and key as a tar
  (never to its own disk) into the labelled volume `wcws-edge-certs` (owner `65532`, mode 0600) that the proxy mounts read-only, and adds
  `tls.certificates` to the dynamic YAML. Kubernetes: a `kubernetes.io/tls` Secret referenced from the Ingress. A monitor publishes
  `certificate.expiring` on the event bus at 30, 14, 7, 3, 1 and 0 days.
- **Published ports** (`ports[].publish`): off unless the organization policy `allowPublishedPorts` is on. Platform and system ports
  (80, 443, 4100, 4443, 5432, 8080, 8088, 8443, Docker and Kubernetes control ports) are never allowed. Below 1024 needs
  `allowPrivilegedHostPorts`; an address other than 127.0.0.1 needs `allowPublishOnAllInterfaces`. Host ports are unique per node and
  checked again when a deployment runs. Docker uses port bindings (default bind 127.0.0.1) and one replica. Kubernetes creates a
  NodePort Service where the host port is used 1:1 as the NodePort, so it has to be in 30000 to 32767, and NodePorts listen on every
  interface, so they also need `allowPublishOnAllInterfaces`. A node's agent config can restrict these flags further, never widen them.
- **Config files** (`configMounts`): a directory of flat-named files per mount path, 256 KiB in total, mounted read-only. Plain files keep
  their content in the spec. A secret file only references an environment secret and its content is resolved at deploy time into the
  signed apply command. Docker fills a content-addressed, labelled named volume through a never-started helper container; Kubernetes uses
  a ConfigMap (a Secret when any file is secret) with a hash in the name, so a content change rolls the workload. Superseded objects are
  pruned after a successful rollout and everything is removed with the workload.

## 7. Database (Postgres, drizzle)

Better Auth tables (user, session, account, verification, twoFactor, passkey, organization, member, invitation,
apikey) plus: `custom_role`, `project`, `environment`, `service`, `service_revision`, `deployment`,
`deployment_log`, `node`, `enroll_token`, `secret`, `compose_stack`, `tag`, `project_tag`, `registry`, `git_provider`, `domain_check`, `backup_target`,
`backup_schedule`, `backup_run`, `metric_sample`, `audit_log` (hash chain, append only, DB trigger blocks UPDATE/DELETE),
`instance_secret` (encrypted CA key, command signing key), `instance_setting`, `webhook_delivery`, `notification_channel`,
`notification_rule`, `notification_delivery`, `schedule`, `schedule_run`, `certificate`.
Every org-owned table carries `organization_id` and is filtered through the scoped repository helper.

## 8. API surface (tRPC router names are a contract; the web app imports `AppRouter`)

`setup`, `me`, `org`, `role`, `project`, `environment`, `service`, `deployment`, `secret`, `node`, `registry`,
`gitProvider`, `certificate`, `database`, `backup`, `template`, `compose`, `tag`, `logs`, `metrics`, `audit`, `settings`, `notification`, `schedule`, `system`.
REST/WS outside tRPC: `/api/auth/*` (Better Auth), `/hooks/git/:providerId` (webhooks), `/healthz`, `/readyz`,
`/ws/terminal/:serviceId`, agent gateway (separate port). Live data uses tRPC SSE subscriptions.

## 8a. Notifications and schedules

**Event bus.** `apps/api/src/events.ts` is the one in-process bus. Sources publish and never wait: the deploy engine
(deployment succeeded, failed, rolled back), the backup runner and scheduler (backup and restore outcomes), the gateway (node
online and offline, heartbeat metrics, workload status) the schedule runner (schedule failed) and the certificate monitor (certificate expiring). `modules/notification`
subscribes, enriches each event with names and a link built from `WCWS_BASE_URL`, matches the organization's enabled rules (event
list plus optional project or service scope) and queues one `notification_delivery` per channel. Node offline notices wait
a grace period (a node that reconnects inside it produces nothing), repeated node, threshold and unhealthy events are dropped
inside a dedupe window, and a resource threshold (CPU, memory or disk over a percentage for N minutes, set per rule) fires once
and re-arms after recovery. The delivery worker claims rows with `FOR UPDATE SKIP LOCKED`, retries with exponential backoff
(30 s doubling to 15 min, six attempts, `Retry-After` honoured), limits each channel to 20 attempts a minute and keeps history for 30 days.

**Outbound safety.** Every provider request goes through `safeFetch` (DNS pinned, no redirects, size and time caps). Slack, Discord
and Teams URLs must be on the provider's own hosts and https. Gotify, ntfy, generic webhooks and SMTP may use LAN addresses only
when the organization policy `allowPrivateNotificationTargets` is on; link-local and cloud metadata addresses stay blocked
either way. Channel credentials are one envelope (`notification_channel.secret`), never returned, and bound to the host they were
created for: editing the host requires entering the credentials again, and a send whose target differs from the bound host is refused.
SMTP requires STARTTLS or TLS unless the channel explicitly opts out (and then refuses passwords); nodemailer connects to the address
the guard validated. Delivery history stores scrubbed error text only.

**Schedules.** `schedule` rows hold a five-field UTC cron and either a shell command or an argument vector. The API turns a shell
command into `["/bin/sh", "-c", command]` and sends it as the agent op `workload.exec`, which the agent runs inside the workload
container through `Runtime.execStream` (Docker and Kubernetes), with a timeout, a 64 KiB scrubbed output tail and a per-workload
concurrency limit; nothing runs on a host. The scheduler follows the backup scheduler (advisory lock per tick, `FOR UPDATE SKIP LOCKED`,
persisted `next_run_at`). A missed firing is recorded as skipped and not replayed, a firing is skipped while the previous run is
still running or the service is stopped, abandoned runs are failed after their timeout plus a margin, and history is capped at 50 runs
per schedule. Failures publish `schedule.failed`.

## 8b. Compose stacks, projects as data, tags, clone, move, watch paths

**Compose stacks** (`modules/compose`, `compose_stack`, `service.stack_id`). A stack is a named group of ordinary services created from one
docker-compose file, pasted or read from a git repository. `@wcws/templates` `convertCompose` is the same converter the templates use
(`convertService`, the port, volume, health and `${VAR}` helpers), run in compose mode: it collects every blocked construct instead of
stopping at the first. Privileged mode, host networking, the Docker socket, host bind mounts, extra capabilities, devices, host pid/ipc,
`security_opt`, `sysctls`, root users, one-shot services, `configs`, `secrets`, external or driver volumes, unknown keys and build contexts
outside the repository are `error` issues and nothing is created. Options only the platform decides (`container_name`, `labels`,
`networks`, `deploy`, `mem_limit`, host port mappings, `restart`, ...) are `warning` issues and notes. Input is capped (256 KiB file, 64 KiB
`.env`, 50 services, YAML alias expansion limit, nesting depth), so a YAML bomb is an error, not a hang.
A service with `build:` becomes a git source of the same repository (context becomes `rootDir`, Dockerfile path relative to it, `target`,
`args`); a context may not be absolute, `..`, remote or use `additional_contexts`, and a build argument that looks like a credential is
refused. Image-only services stay image sources. A git source is read through the provider API (`fetchRepositoryFile`) with the
provider's own token, which is only sent to the provider's host; nothing is cloned by the control plane.
The stack-level `.env` text is one envelope (`compose_stack.env_text`, AAD `compose_stack.env_text:<id>`). Credential-looking values become
environment secrets named `<project>-<stack>-<VAR>` (recorded in `managed_secrets`, removed with the stack unless another service uses them);
the API shows credential values masked (`********`) and a save with the marker keeps the stored value.
`compose.preview` (dry run), `compose.create` (stack, secrets and every service in one transaction through `provisionService`, policy per
service, then a rollout in dependency order through the DeployEngine), `compose.diff` and `compose.redeploy` (re-read the source, update
changed specs as new revisions through `applyServiceSpec`, create new services, deploy everything in dependency order; services that left
the file keep running unless `prune` is set, which takes their workloads off the nodes first). A redeploy keeps what a compose file cannot
express (node, replicas, resources, domains, redirects, basic auth, published ports) from the existing service. `compose.delete` tears the
services down dependents first.

**Project bundles** (`project.export`, `project.import`, `@wcws/shared` `project-bundle.ts`). `wcws.project` version 1: project, tags,
environments, services (specs with node, provider and registry references replaced by bundle-local refs), secret names, stacks. No secret
values, no tokens, no schedules, notifications, deployments or certificates; credential-looking plain `env` values and build arguments are
left out and listed (`redactedValues`), stack `.env` text is redacted. Import validates strictly (size and depth caps, unknown and
prototype keys rejected), takes a caller-supplied node map, creates nothing outside the caller's organization, never creates secrets (it
returns `secretsToCreate`), never deploys, evaluates policy per service in one transaction, and is idempotent through a required client key
(`instance_setting`, same technique as template deploys).

**Tags, clone.** `tag` (name and a colour from `TAG_COLORS`) and `project_tag` assign tags to projects; `project.list` filters by `tagIds`.
`service.clone` and `environment.clone` copy specs and domains, never secret values, deployments or published ports; a domain that would clash is
renamed (`-copy`, `-copy-2`) and reported. Clones are not deployed.

**Move to another node** (`service.moveToNode`). The service keeps its placement (and its old workload keeps serving) until the new workload
on the target node is healthy. The new revision is deployed through the engine; on success the placement switches and the old workload is
removed (volumes kept), on any failure nothing changes. Volume data is not migrated. Audited as a queued and a finished `service.move`.

**Dockerfile target and watch paths.** `source.build.target` is passed to the Docker build API (and re-validated by the builder).
`source.watchPaths` (globs relative to the repository root) restricts push deliveries: a push deploys only when a changed file
(`added`/`modified`/`removed` of the payload, capped) matches; no match records a `webhook.skipped` audit entry and does not deploy. No watch paths,
a payload without file lists (Bitbucket) or a truncated one always deploys.

## 8c. Autoscaling and scale-to-zero

`spec.scaling` is optional and absent means a fixed `replicas`. Fields: `mode` (`fixed` or `auto`), `minReplicas`, `maxReplicas` (default: the
organization's `maxReplicas`), `target` (`cpuPercent`, `memoryPercent`, `requestsPerReplicaPerSec`), `scaleUpCooldownSec` (60),
`scaleDownCooldownSec` (300), `stabilizationSec`, and `sleep` (`enabled`, `idleMinutes` >= 5, `wakeTimeoutSec` 30, `confirmVolumes`).
Policy (`scalingViolations`) and the node checks of `service.preflight` answer per field: sleep needs a public domain, refuses
published ports and databases, needs `confirmVolumes` when there are volumes, a minimum of 0 needs sleep, and a Kubernetes node (or an
agent without the `sleep` capability) cannot sleep.

- **Control loop** (`apps/api/src/modules/autoscale`). One scheduler, one transaction per tick with a try-advisory lock, state in
  `autoscale_state`, every decision in the bounded `autoscale_decision` table (200 rows per service, 30 days). It works from the spec of
  the last successful deployment, never the saved one, and leaves a service alone while a deployment (including a held canary) is queued
  or running. `decide.ts` is pure: the Kubernetes rule `ceil(current * value / target)` per signal, a 10% tolerance band, bounded steps
  (up at most doubles, down removes a quarter), cooldowns, only ready replicas count, and a scale down needs every heartbeat sample of
  the window to agree and every targeted signal to be present. Signals: workload CPU and memory from `metric_sample`, request rate from
  `request_minute`, idleness from `request_log` (health paths and conventional probe paths do not count, so a monitor on the health
  path does not keep a service awake). A decision claims its service (`retry_after`) before anything is sent; the node is then asked for a
  replica count through `workload.scale`, so rollout logic is never duplicated. Events `autoscale.scaled`, `autoscale.slept`,
  `autoscale.woke`; manual `autoscale.scale` and `autoscale.wake` (`service:deploy`, audited as `service.scale` and `service.wake`)
  pause the loop for the scale down cooldown. A deploy resets the state, and an autoscaled service deploys with the count the
  autoscaler had reached unless `replicas` was edited.
- **`workload.scale { ref, replicas }`** through `Runtime.scale`. Docker starts stopped replicas of the serving revision, clones missing
  ones from a running replica (same image, environment, limits and labels), gates them on the health check stored in the
  `wcws.io/scaling` label, then rewrites the Traefik file atomically. Scaling down removes replicas from routing, drains, then removes
  them. A marker under `<data>/traefik/scale` is what status reports as the desired count until the next deploy. Kubernetes patches the
  Deployment's replicas (`scalePatch`) with no new revision and cannot go to zero.
- **Scale to zero and the waker (Docker only).** At zero the Traefik file points every router of the service (host rules, TLS, basic auth
  and headers stay) at the node's waker and the containers stop. The waker is a small HTTP server in the agent, one per node. On
  Docker Desktop it listens on `127.0.0.1` and the proxy dials `host.docker.internal`; on Linux it listens on the gateway address of
  the `wcws-edge` bridge and the proxy dials that gateway. It never binds a wildcard address and no public port is opened; on Linux a
  host firewall must let the edge bridge reach the waker port (default 18099, `WCWS_WAKER_PORT`). On a request it wakes the workload
  through the same runtime path, holds the request until the workload serves or `wakeTimeoutSec`, then replays it to the node's own
  edge proxy (Host kept, hop-by-hop headers stripped, `x-forwarded-*` set, a hop marker added) so TLS, auth and routing stay the
  proxy's, and streams the answer back. On timeout it returns a branded page that refreshes itself. Kubernetes supports autoscaling
  only: a waker there would need a cross-namespace Service into the agent pod and holes in the default-deny policies, and it cannot be
  tested without a cluster; the UI says so on the node.

## 9. UI design direction

OLED black `#000` canvas, near-black surfaces (`#0a0a0a`, `#111`), hairline borders `rgba(255,255,255,.08)`,
Geist + Geist Mono (numbers in mono), one accent (mint, `oklch(0.82 0.16 160)`), semantic colours only for state.
No background animation. Use CSS or `motion` for focused transitions and respect reduced-motion preferences.
Keep effects in the Apache-licensed core original or use dependencies with compatible redistribution terms.
Design loading, empty and error states alongside the normal view.
Phosphor icons only. No emoji. Realistic sample data in empty-state hints, never "Acme/John Doe".
