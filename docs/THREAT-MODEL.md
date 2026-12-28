# Threat model (STRIDE, condensed)

## Assets
Org secrets (env, registry and git credentials, S3 keys), node access (ability to run containers),
source code, backups, the CA key and command-signing key, audit history, user sessions.

## Trust boundaries
1. Browser to API (untrusted client, authenticated by session or API key).
2. API to agent gateway (agents are semi-trusted: a compromised node must not affect other nodes or the control plane).
3. Agent to container engine (workloads are untrusted code).
4. Build workers to source repositories (repository content is untrusted).
5. Webhook senders to API (unauthenticated until HMAC verified).

## Threats and controls
| Threat | Control | Where verified |
|---|---|---|
| Shell injection via names, env, repo URLs | no shell anywhere, argv arrays and engine APIs, zod validation, slug/hostname regexes | `check-invariants`, spec tests |
| Control plane compromise yields every node | agents pull over mTLS; no SSH keys stored; commands are signed but only an allowlisted `Op` union exists; the one command-running op, `workload.exec`, runs inside a workload container with a timeout, an output cap and a per-workload limit, never on the node itself | protocol tests |
| Stolen/forged command replay | Ed25519 signature, agentId binding, 60 s TTL, nonce replay guard | crypto tests |
| Rogue or revoked agent connects | CA-signed client cert required, node row status checked on every connect, revocation closes the socket | gateway tests |
| Enrollment token theft | 15 min TTL, single use, hash at rest, CA pinning prevents MITM | enroll tests |
| Database leak exposes secrets | envelope encryption, per-row AAD, master key outside the DB (file 0600 or env/KMS) | crypto tests |
| Tampered audit log | hash chain keyed with a key derived from the master key (outside the database) plus a DB trigger forbidding UPDATE/DELETE; `audit.verifyChain` and `audit-verify` check it, `audit.head` exports the head hash for an off-system copy; detects accidental or partial edits and edits by someone without the key | audit tests |
| Privilege escalation between members | RBAC with fail-closed procedure meta, org scoping in repository layer | route wiring test |
| Container escape from user workloads | non-root, no-new-privileges, cap drop, resource limits, seccomp default, no host mounts, no socket, PSA restricted | driver integration tests |
| Lateral movement between projects | one network (Docker) or namespace plus default-deny NetworkPolicy (K8s) per environment | driver integration tests |
| Malicious repository during build | build inside an engine build with timeout and size limits, no secrets in build context, optional dedicated build node (`capabilities`) | builder tests |
| Vulnerable or untrusted image | registry allowlist policy, digest pinning, Trivy scan gate | policy and builder tests |
| Webhook forgery and replay | HMAC verify (constant time), delivery-id idempotency | webhook tests |
| Session theft / XSS / CSRF | httpOnly SameSite cookies, strict CSP, no inline scripts, Origin checks, passkeys and TOTP, rate limits | api security tests |
| Terminal abuse | separate `terminal:exec` permission (owner only by default), audited, TTL bound | audit tests |
| Notification channels used as an SSRF proxy | every delivery goes through `safeFetch`; provider webhooks are pinned to the provider's hosts; self-hosted targets on private ranges need the org policy `allowPrivateNotificationTargets`, link-local and metadata addresses never | notification and safe-fetch tests |
| Stored notification credentials sent to another host | credentials are envelope encrypted, bound to the host they were created for, re-entry required to change the host, send-time check | notification tests |
| Scheduled command abuse | creating, changing the command of and running a schedule need `terminal:exec` (owner only by default) on top of `schedule:*`, because a schedule runs a shell or program in the container like the terminal; the output of a run is shown only to callers who hold it; shell wrapping happens inside the workload, runs audited (failures and manual runs), command text kept out of audit metadata, output scrubbed and capped | schedule tests |
| Redirect or basic auth used to inject proxy configuration | no raw proxy config: redirect hosts, paths and targets are validated against strict character sets, the regex is built from escaped literals, output goes through a YAML serializer, and the node re-validates | shared routing and policy tests, driver rendering tests |
| One tenant redirecting or serving another tenant's host | a host claimed by a redirect (or by `wwwRedirect`) cannot be served or redirected by another service; checked on save and again on every deploy | service preflight and deploy tests |
| Basic auth passwords exposed | passwords are environment secrets, hashed with bcrypt on the control plane at deploy time; only hashes reach nodes; logs are scrubbed of the cleartext | pipeline tests |
| Private key of a custom certificate leaks | envelope encrypted per row, never returned by lists, `certificate.revealKey` is audited before decryption, deploy-time delivery only inside the signed command, nodes write it to a 0600 volume or a TLS Secret and never log it | certificate and pipeline tests |
| Published ports used to expose platform services or to reach the host network | org policy gate (off by default), reserved port list, privileged port and bind address flags, per-node uniqueness, node-side re-check that can only narrow the policy | policy and agent refusal tests |
| Config files used to overwrite system paths | forbidden mount prefixes, no nested mounts, flat file names, size cap, read-only mounts, secret file content resolved only at deploy time | policy tests |
| Hostile compose file escalates a container (privileged, host network, Docker socket, bind mounts, devices, host namespaces) | one converter shared with templates, every such construct is an `error` issue and nothing is created; the policy and the node re-check the resulting specs | compose-import and compose module tests |
| Compose build context or Dockerfile reads outside the repository, or a remote context is fetched | contexts are resolved against the compose file's directory inside the stack's own repository; absolute, `..`, `~`, remote and `additional_contexts` are refused; the builder re-resolves paths with realpath | compose-import and builder tests |
| YAML bombs and oversized files exhaust the control plane | 256 KiB and 64 KiB caps before parsing, alias expansion limit, nesting depth cap, 50 services, size caps on every array | compose-import tests |
| Provider token sent to another host through a compose git source | the repository must be on the provider's own host (`resolveGitToken`), the file is read through the provider API only; paths and refs are validated | compose tests |
| Credentials in a stack `.env`, a bundle or build args leak | the `.env` is one envelope, credential values are shown masked, credential-looking values become environment secrets, build arguments that look like credentials are refused, exports omit secret values (names only), redact credential-looking plain variables and redact the stack `.env` | compose and bundle tests |
| Untrusted project bundle creates secrets, reaches another tenant or replays | strict zod schema with caps, unknown and prototype keys rejected, no ids trusted (node, provider, registry maps resolve through the caller's organization), no secrets created, no deploys, policy per service in one transaction, idempotency key | bundle tests |
| A push to a watched repository deploys for unrelated files, or a crafted payload hides changes | changed files come from the verified provider payload with a cap; an unknown or truncated list fails open (deploys), a skip is audited as `webhook.skipped` with a count only | webhook tests |
| Moving a service leaves it down or loses data silently | the old workload serves until the new one is healthy, a failed deployment changes nothing, volume data is never purged and the warning says it is not migrated | move tests |
| Log leakage | redaction paths + `scrubString`, secrets never in `Op` logs | logger tests |
| Access logs leak visitor data or credentials | Traefik drops all fields but a whitelist, all headers and all query parameters; the agent's parser keeps only the schema fields, truncates client addresses and strips any query; the protocol rejects a path with a query; no column exists for anything else | shared access-log, runtime-docker and requests tests |
| A node attributes traffic to another tenant's service or floods the request tables | the control plane maps names to services of the sender's organization and node only, clamps timestamps, rate limits per node, caps buffers, and trims the ring and aggregates | requests tests |
| Platform backup used to exfiltrate the database | operator organization only (the dump holds every tenant's rows), owners only, audited, rate limited, one at a time, size and time capped, encrypted to the org age key while streaming, `pg_dump` with argv only and the password in its environment | platform tests |
| Account takeover through single sign-on | verified email must be a boolean true, exact domain allowlist, a provider identity is never joined to an existing account by email (also case-insensitively), linking needs a signed-in session and the same email, owner is never a default or mapped role, removed members are not re-added | sso tests |
| Forged or confused ID tokens | asymmetric algorithms only (none and HS* refused, no key is ever an HMAC secret), key chosen by kid from the provider's JWKS, RSA at least 2048 bits, iss, aud, azp, exp, nbf, iat (60 s skew) and nonce checked, state single use and bound to a browser cookie, PKCE S256 | sso and oidc tests |
| Client secret sent to another host | envelope encrypted, token endpoint host pinned when the provider is saved, a moved endpoint is refused until an admin approves it, the secret has to be re-entered when issuer or client id change | sso tests |
| Identity provider used as an SSRF proxy | discovery, keys and tokens go through safe-fetch; private providers need the org policy `allowPrivateSsoProviders`; endpoints must be http(s) | oidc tests |
| Enforce-SSO locks everyone out | owners keep password and passkey access as break-glass, enforcing needs an enabled provider and an actor who can still get in, the last enabled provider cannot be removed while enforced | sso tests |
| Takeover through the password reset path | no email and no "forgot password" endpoint: a link is made only by an owner or admin holding `member:reset_password` (never for oneself, an owner's only by an owner, never for someone with permissions the caller lacks) or by the server operator through the CLI; the token is 32 random bytes plus a public id, only a SHA-256 of the secret is stored, compared in constant time, bound to one user, valid 30 minutes, single use (claimed atomically with the password write), and issuing a new one invalidates the earlier; the token travels in the URL fragment and is checked and redeemed by POST, so it reaches no access log or Referer header; every bad token (unknown, wrong, used, replaced, expired, malformed) gets the same answer; per address and per token rate limits; redeeming ends all sessions and trusted devices, keeps 2FA, passkeys and API keys; every issue, redeem and refusal is audited without secrets | password reset tests |
| Second factor removed by an attacker | no dashboard or API path turns two-factor off for another account and a password reset never does; only the server operator can, with `wcws reset-2fa --yes`, audited as the system | password reset and cli tests |
| DNS provider credentials leak or go to another host | one envelope per row bound by AAD, never returned or audited, sent only inside the signed `node.prepare`, test calls restricted to the provider's own https host, visible to host root through the proxy container environment (residual) | dnsProvider and runtime-docker tests |
| Hostile logo or favicon upload | type decided from content, dimensions and 256 KiB capped, SVG parsed with an allowlist parser and rewritten (scripts, handlers, foreignObject, external references, styles, DOCTYPE and CDATA refused), served with a fixed type, nosniff and `default-src 'none'; img-src 'self'; sandbox`, instance branding changeable only by the first organization | branding tests |
| Instance-wide actions used by a tenant's owner (whole-database backup, updater, platform facts, unscoped logs) | an `is_operator` flag on the organization that first-run setup created (one at most, by a unique index); these actions need that organization and the usual permission, with a clear refusal otherwise; `me.get` hides the permissions elsewhere | operator, platform, updates and logs tests |
| Another organization's identity provider takes over a pending invitation | an account created by single sign-on is bound (`user.sso_organization_id`, not a foreign key) to the organization of the provider and can only see and accept that organization's invitations | sso tests |
| A provider hands out a role its owner could not assign | the roles must pass the same subset rule as invitations when saved, and are checked again at every sign-in against the person who last set them; owner is never allowed | sso tests |
| An image's labels speak for the runtime (routing, scaling, redirects) | every reserved `wcws.io/` label is set explicitly on every container the runtime creates (empty when off), labels read back are parsed by a strict schema, an image that carries a reserved label is refused at deploy, and a restored routing may not claim a host another workload on the node serves | runtime-docker label tests |
| A tag-less image reference pulls every tag | references are normalised to `:latest` at validation and again at the pull | shared and runtime-docker tests |
| One service saturating a node | optional org ceilings for memory, CPU, volumes and volume size (default none), checked at save and again by the node | resource limit tests |
| A new service captures part of another service's host | a longer path on a host another service serves is refused unless the organization allows it; only new domains are checked | domain shadow tests |
| Sign-in lockout of an owner by guessing | failed sign-ins only, counted per account and address, per address, and per account over all addresses (30 per hour) with addresses that signed in during the last 30 days exempt from the last; the first trip is audited | sign-in limit tests |

## Known residual risks (documented, not hidden)
- On macOS Docker Desktop, builds run in the Docker Desktop VM, which is a shared kernel with other containers.
  Production should run `build` capability only on dedicated build nodes.
- A node's agent can read secrets for workloads scheduled on that node. This is inherent to running them.
- Master key on local disk protects against database leaks but not host root compromise; use KMS in production.
- A reset link is a bearer credential until it is used or expires (30 minutes): whoever holds it can set the account's
  password, and the admin or operator who made it saw it. Anyone with root on the control server can also print a link for
  any password account, as they could already edit the database. Keep two owners with passkeys.
- Builds are not sandboxed beyond the container engine (no gVisor or Kata). A malicious Dockerfile runs in the engine
  with resource limits, a timeout and no host mounts. Use a dedicated, disposable build node for untrusted repositories.
- The Kubernetes agent ServiceAccount (`deploy/k8s/agent-rbac.yaml`) is a ClusterRole. It can create namespaces and
  read secrets and exec into pods cluster-wide, so a compromised Kubernetes agent is close to cluster-admin on that
  cluster. Tighter per-namespace RoleBindings created by a cluster admin would reduce this; they are not implemented.
  Run the agent only in clusters dedicated to this control plane.
- Build-capable nodes are trusted for what they report: a compromised build node can return an arbitrary image digest
  (the control plane only checks it is a digest of the requested repository) and eligibility for builds comes from
  capabilities the agent declares.
- Docker nodes have no egress filtering between workloads and the LAN, host gateway or cloud metadata endpoint, and no
  aggregate per-environment quota. Kubernetes environments do (default-deny NetworkPolicy, quota). Treat Docker
  environments as one trust domain per node.
- `secret:reveal` is not a hard boundary against a developer who can deploy: a developer can attach a secret to a service
  that prints its environment and read the logs. Grant `service:update` and `service:deploy` accordingly.
- Kubernetes backups pass the database password inside the exec command arguments (visible in the API server request
  log). Docker backups pass it as an environment variable. Prefer the Docker runtime for databases until this is fixed.
- Agent client certificates last 365 days and cannot be renewed in place. Re-enroll before expiry.
- The agent's command replay guard is in memory, so an agent restart reopens a 60 second replay window for commands
  captured in that window.
- Single sign-on bypasses local two-factor: the identity provider owns multi-factor. Existing sessions stay valid after enforcement is switched on until they end. The SSO callback and the OIDC flow were exercised against a local fake provider, not a real Keycloak, Authentik or Google.
- Passkey registration and real WebAuthn ceremonies, and the Kubernetes add-server flow in the UI, were not exercised
  end to end in this build.
- Build cache pruning has no Berth label to select by: pruning it clears the whole container engine's build cache, so it is
  only allowed on nodes with the `build` capability and needs an explicit target. On a shared developer machine this also
  removes other tools' cache. Unlabelled pulled images are never pruned.
- Kubernetes volume restore extracts in place and overlays existing files (Docker stages into a scratch volume and swaps after
  checking size and sha256). An integrity failure can therefore only be reported after files were written, and it needs a
  running pod. Take a backup first.
- Docker volume backup and restore (exercised against a real engine with a 1.5 GiB volume; memory stayed near 100 MiB): a backup is
  checked as it streams and fails if the volume holds a device, FIFO or setuid/setgid file, because a restore would refuse it
  (setgid and sticky directories are fine). A restore needs free disk for a second copy of the volume (the scratch volume) and keeps
  the volume's own root directory owner and mode rather than the archive's. If the agent
  dies mid restore a scratch volume remains until `unusedVolumes` pruning removes it (one hour grace). The swap step cannot be made
  atomic: if it fails the error says the volume may be incomplete, and the backup is the recovery path. Backups of a running
  service are crash consistent only. A backup and a restore of the same volume refuse to overlap on one agent.
- The edge proxy access log grows without bound while the agent is stopped, because only the agent rotates it.
- Host names are not ownership-verified. The first service to use a name keeps it (names are unique across the instance, so another organization cannot serve the same name), and a longer path on a host another service serves is refused unless the organization allows it. Someone who names a host they do not own can still reserve it and make the owner's own attempt fail ("already used"). The refusal says nothing about who holds the name.
- The audit chain is keyed with a key derived from the master key and kept outside the database. It detects an edit, removal or insertion by someone who can write the database but does not have the key, and accidental or partial damage. It does not stop someone who holds both the database and the master key (the host's root), and cutting entries off the end is only noticed if you wrote the head hash down somewhere else. A chain made before the switch stays unkeyed up to the switch and anyone with write access could have rebuilt that part.
- Docker volume sizes (`sizeGiB`) are not enforced by the engine. The organization's `maxVolumeGiB` limits what can be asked for, not how large a volume grows.
- Uploaded archives are hostile input. They are validated on receipt (`@wcws/archive`: traversal, links, devices, setuid, bombs,
  entry and size limits) and again, with the same limits, when the build node extracts them. The API validates from what the
  archive declares; a zip that lies about sizes is only caught during the agent's extraction, which fails the build. Uploads are
  kept unencrypted under `<data>/uploads` (mode 0600) until deleted or 24 hours after they stop being referenced, and count
  against a 2 GiB per-organization quota. A grant lets one node download one archive up to 3 times within 10 minutes.
- Uploaded database dumps are hostile input that is never parsed on the control plane: it reads the first bytes to tell the
  format and stores the rest. A dump is opened by a member with `database:import` and `service:update`; the upload routes
  (`/api/database-dumps/...`) then take only that dump's token, which is random, stored as a hash, limited to adding parts to
  one dump and ending it, and dead after 6 hours or once the upload is complete. Whoever holds the token during that time can
  decide what the dump contains, so the command that carries it belongs on the old server only. The dump is restored with the
  target database's own credentials in the locked-down import container, on the target's environment network: a hostile dump
  can do to that one database what its user can do, and nothing else. Dumps are kept unencrypted under `<data>/dumps`
  (mode 0600) until imported or 24 hours old, at most 8 GiB each and 24 GiB per organization. A grant lets the database's node
  download its dump up to 3 times within 10 minutes; the node checks size and SHA-256 before any container sees the file. If
  the control plane dies between the check and the load, the dump volume stays on the node until unused volumes are pruned.

## Uptime probes and public status pages

Probes: a control plane check goes through `safeFetch`/`safeTcpConnect`/`safeTlsPeer` (public addresses only, validated address pinned, redirects only
same-host https, 512 KiB body cap, 30 s cap). Creating a control plane check refuses private literals and `.local`/`.internal` names up front. A
node probe (`probe.run`, `probe` capability, signed command) may reach loopback and private networks only when the control plane sets
`allowPrivate` (check bound to a service on that node, or org policy `allowPrivateProbes`); the agent re-validates every address and every redirect
hop, never connects to cloud metadata addresses, and answers with a short generic reason, never a response body. Residual risk: a member with
`uptime:create` can make the control plane open TCP connections to arbitrary public host:port pairs (rate limited, 200 checks per organization).

Public status pages: unpublished by default; publishing needs `statusPage:publish`. Unknown, unpublished and invalid addresses answer identically.
Only checks attached to a published page are read, and only a display name, a state, uptime numbers and (unless hidden) the last latency leave:
no URL, host, port, error text, node or service name, and no internal id (incident ids are opaque hashes per page). Hand-written incident and
maintenance text is published verbatim, so write it for the public. Endpoints are rate limited per IP (120 per minute), cached 15 s on the server
and 30 s in browsers, and bounded in size (60 components, 90 days packed). The SPA route `/status/<slug>` is not behind sign-in.

## Image update checks

`image.check` (`imageCheck` capability, signed command) makes the node ask an image's registry for the digest of a tag (a manifest HEAD, never a pull) and
compares it with the digests its engine holds for the image the workload runs. Requests are https only, at most 3 redirects, 15 s each, with a 4 MiB manifest
and 64 KiB token cap; every hop's host is resolved first and cloud metadata addresses are refused (private registry addresses stay allowed, as the engine's own pulls
reach them). Saved registry credentials go only to the image's registry and to a token service on the same two-label domain (Docker Hub, GitLab); a token
service on any other host is asked anonymously, and a redirect to another host drops the token. The control plane reads the image's `org.opencontainers.image.source`
label only to build a GitHub releases link (ghcr.io and Docker Hub images, https://github.com, never fetched). Residual risk: a member with `service:create` can make
a node request `https://<host>/v2/...` for a registry host of their choosing; no response body is returned, only a digest comparison or a short status message.

## Vulnerability scans of running images

`image.vulnScan` (`imageScan` capability, signed command, `service:update` and audited on the control plane) scans the image a workload's serving container was
started from. The scanner is Trivy in a short-lived container made from the image pinned by digest in the agent (`TRIVY_IMAGE`), and it does not get the Docker
socket: the agent exports the image from its own engine to an archive, copies it into the container and the scanner reads that file, so the scanner never
holds a handle to the engine and needs no registry access and no credentials. It runs unprivileged with a read-only root filesystem, all capabilities dropped,
`no-new-privileges`, a 2 GiB memory limit, a pids limit, the default bridge network (it needs it only to download its vulnerability database from the
public registry on first use and then daily), and two volumes: the named cache volume and an anonymous one that holds the archive. The container and its anonymous volume are removed on every
path, the whole scan has a 10 minute limit, an image over 3 GiB is refused before it is exported, and the report is read through a 32 MiB cap: a larger
one fails the scan instead of being cut off. Only the agent can start it; the control plane never supplies an image name to run or an argument to the
scanner. What leaves the node is counts, at most 200 findings (id, package, versions, a title cut at 200 characters) and the database date. Residual risks: the
scanner image and its database are downloaded from public registries (a compromise there reaches an unprivileged, engine-less container that holds only the
image archive); the exported archive sits briefly in the agent's temporary directory (removed afterwards) and is as sensitive as the image itself; a scan costs
about 264 MB for the scanner image and 1.7 GB for the database cache per node, which is why the weekly scan is off unless an organization turns it on.

## DNS records set through a provider token

A saved Cloudflare token (also used for DNS-01 challenges) lets the control plane read and write DNS records, so it can edit DNS, and anyone who holds
`dnsProvider:create` or `update` chooses what the token can reach: scope it to the zones Berth serves (Zone: DNS: Edit and Zone: Zone: Read on those zones only).
Berth only ever creates an A record or changes the address of the one A record that exists, for a host that is a domain of a saved service (or the www counterpart of
its www redirect); `service.fixDomainDns` refuses every other name, so it cannot be used to edit arbitrary records in the zone. It never deletes a record, leaves
a name that has a CNAME, AAAA, HTTPS or several A records alone, keeps a record's proxied flag, TTL and comment when it changes the address, and refuses an address
that is not a public IPv4 address. The automatic mode (org policy `autoDnsRecords`, off by default) only creates records that are missing; a record that points elsewhere
is changed only by a person's click (`service:update` and `dnsProvider:read`). Every change is an audit entry (`service.fix_dns`: host, provider name, old and new content,
automatic or not), never the token. Requests go through the SSRF-guarded client to `api.cloudflare.com` over https with a 10 s timeout and a 512 KiB cap; errors are
fixed sentences or Cloudflare's own text cut at 160 characters and scrubbed. Residual risks: a member who can create a service can make Berth create A records, pointing at that
service's own server, for any name in a zone the token covers that no record exists for (the tradeoff of the automatic mode, which an administrator has to turn on; with it off a click is required); and a token with wider
scope than the zones Berth serves is more than Berth needs.

## Waker (scale to zero)

The waker is public by nature: it answers for hosts whose service sleeps and authenticates nobody (the proxy's basic auth still runs
first). Controls: it is only reachable from the edge proxy's bridge or the host loopback and never bound to a wildcard address; it
resolves the `Host` header against sleeping workloads of its own node only (read from container labels), so it cannot wake another
node's or tenant's service; it forwards only to the node's own edge proxy on a fixed socket, with origin-form paths only (no absolute
URLs, no CONNECT, no IP hosts), a hop marker that refuses loops (508), per-host token buckets (429), a body cap (413), a concurrency
cap and timeouts; unknown hosts get a rate limited 404 and never trigger a wake. WebSocket upgrades only start a wake. Residual risks:
the leg to the https entrypoint skips certificate verification because it is a loopback socket to our own proxy; the client address
the application sees for the first request after a wake is the waker's; any local container that can reach the bridge gateway can send
requests to the waker, which can at worst wake services that opted in.

## Update channel

Once a trusted verification key is installed, the updater checks signed releases and refuses downgrades by default.
The initial bootstrap is a separate trust decision: the installer script itself supplies the public key. Check the
script and key through an independent trusted channel before first use. A fork's signature identifies its publisher,
not the upstream project. See [Releasing](RELEASING.md) for key custody and rotation.

| Threat | Control |
| --- | --- |
| Malicious or hijacked release host, MITM | Ed25519 signature over the exact manifest bytes against a key pinned in the image/package; artifact size and SHA-256 come only from the signed manifest; https only, no downgrade of scheme across redirects. |
| Compromised control plane asks for a bad update | The request file holds only a version and a manifest digest. The root updater re-downloads and re-verifies manifest and artifacts itself, checks the digest, the channel, expiry and anti-rollback. The control plane has no Docker socket and no command channel. Residual: it can make the updater fetch the (https) URL hint it wrote when `.env` has no URL; use `--update-url` to pin it on the host. |
| Rollback to a vulnerable version | Versions lower than installed are refused by API, updater, agent and swap helper; only a host operator can pass `--allow-downgrade`. `expiresAt` limits replay of old manifests (freeze). |
| SSRF through the manifest URL | Syntax checks at input (https, DNS name, no credentials/query), and every fetch (and redirect hop) goes through the SSRF-guarded safe fetch; responses and files are size capped. |
| Symlink/path tricks in the shared `updates` directory | The root updater never writes files into it except by atomic rename of its own temp files, never follows links when reading, and downloads/extracts only in a root-only work directory. Archives with links, devices, absolute or `..` paths are refused. |
| Compromised agent installs code | The root swap helper copies the staged files, re-verifies signature, size, SHA-256 and version, and extracts them itself; the pinned key is root-owned. New agent must connect within 2 minutes or the old files return. |
| Signing key theft | Offline key, 0600, never in the repository; rotation by overlapping pins (docs/RELEASING.md). Theft is the residual risk: the key can sign anything. |
| Availability | Update failure leaves the old version running or rolls back automatically; a database backup is taken first. Migrations are not reversible, so rollback after a migrating release may need a restore. |
| Root updater used to reach internal addresses | the updater resolves each download host once, refuses any host that resolves to a loopback, private, link-local, CGNAT, multicast or cloud metadata address (IPv6 included), connects with `curl --resolve` to exactly the addresses it checked, and checks every redirect hop the same way; the signature chain is unchanged | updater script tests |

## Shared front door (single-server mode)

With `WCWS_SINGLE_SERVER=1` (written only by the installer or `berth apps enable`) one Traefik, the control plane's, serves both the web UI and the apps of the local node. The local agent enrolls with a single-use token and mutual TLS like any agent; it has no special trust path and is told the proxy's container name through its unit (`WCWS_EDGE_EXTERNAL_CONTAINER`), never from the environment of the machine.

| Threat | Control | Where verified |
| --- | --- | --- |
| An app claims the control plane's host and takes the sign-in page | Three layers. The API refuses a domain or redirect source equal to the control plane's host (create, update and the deploy re-check). The agent refuses the same host (apply and every route write), reading the host from its own gateway address. The UI routers have priorities (1000000 and above) far over anything a route file can have (rule length, 10000 for redirects, 10 for wildcards). Wildcards stay allowed: they do not match their own base name and always rank below the UI. | `reserved-hosts.test.ts`, `external-edge.test.ts`, `single-server-compose.test.ts` |
| The agent (or an app route file) overwrites or deletes the control plane's route file | The agent only writes and removes names that start with `wcws-app-`; the control file is `berth-control.yml`, placed by root with a temporary name Traefik ignores. A compromised agent could still replace it: it already holds Docker group access, which is root equivalent. | `external-edge.test.ts` |
| Tenant containers reach the Docker socket, the database or the control plane's network | Nothing changed: the proxy joins one network per environment that has a public service and the control plane's `edge` and `wcws-edge` networks; apps are only on their own environment network. `backend` stays internal and the proxy is not on it. Detaching never touches the control plane's networks (only networks labelled as environments). | `external-edge.test.ts` |
| An app's router changes the UI's TLS options or certificate resolver | The UI route file sets the TLS defaults and uses the `le` resolver by name; app route files only reference the resolver and carry their own certificates. There is no entrypoint-wide resolver, so an app with its own certificate never triggers an ACME request. | `single-server-compose.test.ts` |
| Request metrics leak UI traffic or deploy hook tokens | UI routers are excluded from the access log (`observability.accessLogs: false`), as the deploy hook router already was; the log keeps the whitelisted fields only. | `single-server-compose.test.ts` |

Residual risks: DNS-01 and wildcard certificates are not available in this mode (the proxy's environment is not the agent's to change); the proxy is recreated by compose on upgrades and the agent re-attaches the environment networks within about 20 seconds (`Runtime.maintain`); one proxy means one process to patch for both the UI and the apps.
