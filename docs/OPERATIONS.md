# Operating Berth

Commands below run in `/opt/wcws-control` (the install directory) on the control server unless stated otherwise.
`docker compose` there reads `.env` and `compose.yaml` (the release's `docker-compose.prod.yml`, installed under the name
Compose looks for) and merges `compose.override.yaml` if you made one.

## What lives where

| Thing | Location | Notes |
| --- | --- | --- |
| Database | volume `wcws-control_pgdata` (Postgres 17) | users, orgs, services, audit log, encrypted secrets, the encrypted CA and signing keys |
| Master key and session secret | volume `wcws-control_data`, `/data/keys/master.keys.json` and `auth.secret` (mode 0600) | the key that encrypts every secret column |
| Application logs | volume `wcws-control_data`, `/data/logs/api.<n>.log` | JSON lines |
| Certificates for the UI | volume `wcws-control_acme` | Traefik's ACME account and certificates |
| Settings and generated secrets | `/opt/wcws-control/.env` (mode 0600) | database password, domain, ports |
| Backups | `/opt/wcws-control/backups/` (mode 0700) | written by `backup-db.sh` |
| Pre-upgrade copies of config | `/opt/wcws-control/rollback/` | written by `upgrade.sh` |

## Backups

Back up two things, and keep them in different places:

1. the **database** (`pg_dump`), and
2. the **master key file** `/data/keys/master.keys.json`.

```bash
sudo ./backup-db.sh                    # database dump into ./backups, plus a reminder about the key
sudo ./backup-db.sh --plain-key        # also writes the key, unencrypted (mode 600): move it off the server at once
```

To have the script encrypt both files, generate an [age](https://age-encryption.org) key pair on a trusted machine
(`age-keygen -o backup-key.txt`), put the public key (`age1...`) in `.env` as `WCWS_BACKUP_AGE_RECIPIENT`, and install
`age` on the server. Then `backup-db.sh` writes `wcws-db-<time>.dump.age` and `wcws-masterkey-<time>.json.age` and keeps
no plaintext. Keep `backup-key.txt` offline; without it the encrypted backups are unreadable. The script refuses to
write a plaintext dump when a recipient is set but `age` is missing.

Schedule it (and copy the results off the server, for example with `rclone` or `scp`):

```bash
# /etc/cron.d/wcws-backup
17 3 * * * root /opt/wcws-control/backup-db.sh --keep 14 >> /var/log/wcws-backup.log 2>&1
```

`--keep N` prunes older database dumps in the backup directory (default 14); key copies are never pruned. Test a
restore on a spare machine at least once; an untested backup is a hope.

Services that run databases through Berth (managed Postgres, MySQL and so on) have their own encrypted scheduled
backups to S3-compatible storage, configured in the UI. They are separate from this control-plane backup.

### Why losing the master key loses every secret

Secrets (environment variables, registry and git credentials, S3 keys, webhook secrets) are stored as envelopes: each
value is encrypted with its own data key, and that data key is wrapped by the master key. The master key is not in the
database, so a dump alone cannot decrypt these values. A dump still contains sensitive account and operational
data. Protect it even when the master key is stored separately. Without the key,
decryption failure is an error and there is no fallback, no recovery key and no way for us to reset it. Losing
`master.keys.json` means:

- every stored secret is gone and has to be entered again,
- the instance CA private key and the command-signing key are stored encrypted with the same master key, so the control
  plane can no longer sign commands or issue certificates. Every agent must be re-enrolled against a new CA.

So a database dump without the matching key file is not a backup of your installation. The key file holds every key
version ever used, which is why backing it up after `wcws rotate-keys` also covers your older dumps.

## Restore

Restoring replaces the whole control-plane state with the dump. Use the dump and the key file from the same time (or
the latest key file, which also opens older dumps).

```bash
cd /opt/wcws-control
umask 077
# 1. decrypt if the backup is age-encrypted (on a machine that has your private key)
age --decrypt --identity backup-key.txt wcws-db-<time>.dump.age > wcws-db.dump
age --decrypt --identity backup-key.txt wcws-masterkey-<time>.json.age > master.keys.json

# 2. stop the control plane (Postgres keeps running)
docker compose stop control-plane

# 3. recreate the database and load the dump
docker compose exec -T postgres psql --username wcws --dbname postgres \
  --command 'DROP DATABASE IF EXISTS wcws WITH (FORCE)' --command 'CREATE DATABASE wcws OWNER wcws'
docker compose exec -T postgres pg_restore --username wcws --dbname wcws --no-owner --exit-on-error < wcws-db.dump

# 4. put the master key back (only when the data volume is new or the key was lost)
docker compose run --rm --no-deps --volume "$PWD/master.keys.json:/restore/master.keys.json:ro" \
  --entrypoint sh control-plane -c 'install -d -m 700 /data/keys && install -m 600 /restore/master.keys.json /data/keys/master.keys.json'

# 5. start and verify
docker compose up -d
docker compose exec control-plane wcws doctor
docker compose exec control-plane wcws audit-verify
shred -u wcws-db.dump master.keys.json
```

To restore onto a brand new server: install the same release with `install.sh`, then run steps 2 to 5 (after `install.sh`
the control plane has created a fresh key; step 4 overwrites it with yours). Point DNS at the new server first so the
gateway certificate and the agents' stored gateway address keep matching. Agents reconnect on their own; their client
certificates are signed by the CA that is inside the restored database.

If the old key is gone for good, there is no restore of secrets. Start a clean install and re-enroll the agents.

## Platform backups (Settings, Web Server)

Owners can back up the control-plane database from the UI, next to the `backup-db.sh` route above.

- **Download.** `POST /api/platform/backup/download` streams an age-encrypted `pg_dump` (custom format) to the browser. It is
  encrypted to the organization's age recipient (the key under Backups, Encryption key) while it is produced, so no plaintext
  dump exists. Owners only (`platform:backup`), three per ten minutes, one dump at a time, 512 MiB and ten minutes at most, and
  every download is audited (`platform.backup_download`). A dump that fails or hits a cap ends the response with an error, never a
  complete-looking file.
- **Scheduled local backups.** The same page sets a cron (UTC, at most hourly) and how many files to keep. Files go to
  `<data>/backups/platform/` (directory 0700, files 0600) as `platform-<org id>-<UTC time>.dump.age`. Several API instances are safe:
  one claims each run under an advisory lock. In the compose install `<data>` is the `data` volume, so copy the folder off the server.
- **pg_dump.** It runs with an argument vector (no shell), connection details as arguments, and the database password only in its
  `PGPASSWORD` environment (the child gets no other secret). The control plane image installs `postgresql-client-17`, the major version
  of the pinned Postgres; a development run needs `pg_dump` in `PATH`. Without it the page shows "Platform backups are not available"
  and the actions refuse. A client older than the server cannot dump it and is reported as incompatible.
- **The master key is not in the dump.** `data/keys/master.keys.json` must be backed up separately and offline. A database backup
  without it cannot open any stored secret. Restore with `age --decrypt` and `pg_restore` as described under Restore.

## Requests, monitoring and the Docker page

- **Requests** reads the edge proxy's access log. On Docker nodes Traefik writes JSON to `<agent data>/edge-access/access.log` (a directory
  only the proxy user and the agent's group can use); the agent rotates it at 16 MiB, keeps one old file, tails it and ships batches. Only
  the time, router and service name, host, method, path without the query string, status, duration, bytes and the client address cut
  to /24 (IPv6 /48) are kept; all headers and query parameters are dropped at the source and again by the agent's parser. The first
  `Prepare` after an upgrade recreates the edge proxy once (a few seconds without routing) because its configuration changed. If the
  access log directory cannot be prepared the proxy runs without it and Requests shows an empty state. On Kubernetes the agent follows the
  Traefik pods' log through the API; the chart values in `deploy/k8s/traefik-values.yaml` must enable the JSON access log. Aggregates are
  kept 7 days per service and minute, the recent ring holds at most 20,000 requests per organization.
- **Monitoring** shows one server or all of them. Network counters come from `/proc/net/dev` on Linux Docker hosts and from the workloads'
  counters elsewhere. Threshold lines come from the enabled notification rules for node resources.
- **Docker** (`/docker`) shows the node resources read-only, with restart, stop and start for managed services.

## Logs

- **Containers.** Everything logs JSON lines to stdout. Docker keeps 5 files of 10 MB per container:
  `docker compose logs -f control-plane`, `docker compose logs traefik` (Traefik also writes an access log).
- **Application log files.** `/data/logs/api.<n>.log` inside the `data` volume (`docker compose exec control-plane ls
  /data/logs`), rotated daily or at 20 MB, 14 files kept. Request ids tie a UI error to its log lines. The same records
  are searchable in the UI under Platform logs. Secrets are redacted by key name; do not paste logs into public places anyway.
- **Agents.** `journalctl -u wcws-agent`, plus rotating files in `/var/lib/wcws-agent/logs`.
- **Audit log.** An append-only, hash-chained record of every mutation, kept in the database. `docker compose exec
  control-plane wcws audit-verify` re-computes the chain; run it after a restore and periodically.

## Monitoring

- `GET /healthz` returns 200 while the process is up. `GET /readyz` also checks the database and answers 503 when it is down.
  Point an external uptime monitor at `https://<domain>/readyz`; that exercises DNS, the certificate, Traefik and the API in one go.
- Container health: `docker compose ps` (all three services show `healthy`). The control plane and Traefik have Docker
  health checks, so `docker events --filter event=health_status` or any container monitor can alert on them.
- `docker compose exec control-plane wcws doctor` checks the database, migrations, key file permissions and the key ring.
- Node status and last-seen time are in the UI under Servers. An offline node is one whose agent has no open connection.
- Watch disk usage of Docker's data root (`docker system df`), the `pgdata` volume and `/opt/wcws-control/backups`.
- Certificates: Traefik renews the UI certificate about 30 days before expiry. To see the current one:
  `echo | openssl s_client -connect <domain>:443 -servername <domain> 2>/dev/null | openssl x509 -noout -enddate`.
  The gateway certificate (port 4443) is renewed by the control plane within 30 days of expiry.

## Rotating the master key

```bash
sudo ./backup-db.sh --plain-key                      # fresh backup first; move the key copy off the server
docker compose exec control-plane wcws rotate-keys   # adds key version N+1 and re-encrypts every secret column
docker compose restart control-plane                 # so new values are encrypted with the new key
sudo ./backup-db.sh --plain-key                      # the key file changed: back it up again, off the server
```

`rotate-keys` appends a new key to `/data/keys/master.keys.json`, keeps the old versions in that file, and re-wraps every
envelope in one transaction (a failure rolls the whole thing back and it can simply be run again). It writes an audit
entry. It works only when the key comes from the key file; with `WCWS_SECRET_KEY` set it refuses, and you rotate in your
secret manager instead. Old dumps need the old key versions, so never delete the file's earlier entries and keep every key
file backup as long as the dumps it unlocks.

## Recovering access: lost password or lost two-factor

There is no email reset. Run these on the control server, in the install directory (`/opt/wcws-control` by default), as a user
that can run Docker. They talk to the database directly, like `wcws doctor` and `wcws audit-verify`.

```bash
cd /opt/wcws-control
docker compose exec control-plane wcws reset-password --email maren@example.com
docker compose exec control-plane wcws reset-2fa --email maren@example.com --yes
```

- `reset-password` prints a one time link, `<WCWS_BASE_URL>/reset-password#token=...`, valid for 30 minutes, and works for
  owners too. Whoever opens it chooses a new password (12 to 128 characters); that ends every session of the account and every
  "trust this device" record, and keeps two-factor, recovery codes, passkeys and API keys as they are. A new link replaces an
  older unused one for the same account. An account without a password (single sign-on only) is refused. Copy the link from
  your terminal to the person over a private channel; it is a credential until it is used or expires. The link is built from
  `WCWS_BASE_URL`, so check that value if the host in the link is wrong.
- `reset-2fa` deletes the account's authenticator secret and recovery codes and clears its trusted devices. It refuses to run
  without `--yes` and prints what it would do instead. The password, passkeys and sessions are not touched. The person signs
  in with the password alone and enrolls again under Settings, Account security.
- Owners and admins can also create the link from Settings, Members (permission `member:reset_password`; an owner's link only
  from an owner, never for oneself). Two-factor can only be reset with the command above.
- Both commands write audit entries (`auth.password_reset_issue`, `auth.2fa_reset`) with the actor shown as the system
  (`wcws cli`). Redeeming and refused attempts are audited too (`auth.password_reset_redeem`, `auth.password_reset_failed`).
  No entry holds the link, the token or a password. Read them on the Audit page; `wcws audit-verify` checks the chain.

## Agent certificate expiry

An agent's client certificate is valid for 365 days and there is no in-place renewal yet. Check with
`sudo -u wcws-agent /opt/wcws-agent/bin/wcws-agent status --data-dir /var/lib/wcws-agent` (it prints the days left and exits
non-zero once expired). An expired agent cannot connect. Re-enroll before that, with overlap:

1. In the UI create a new join token for the same machine (Servers, Add server).
2. On the server: `sudo systemctl stop wcws-agent`, move the old identity aside
   (`sudo mv /var/lib/wcws-agent/agent /var/lib/wcws-agent/agent.old`), then run `install-agent.sh` again with the new token.
3. Enrollment creates a new node record with a new identity (a name that already exists gets a short suffix). Move services
   from the old node to the new one, then delete the old node in the UI, which revokes its certificate. Plan this in a
   maintenance window; deleted or revoked nodes are refused at connection time even with a valid certificate.

Put a reminder in your calendar 11 months after each enrollment.

## Custom certificates, config files and published ports on nodes

- **Custom TLS certificates** (Settings, Certificates) are stored encrypted in the database and reach a Docker node only inside the
  signed deploy command. The agent writes them into the Docker volume `wcws-edge-certs` (owner uid 65532, mode 0600), which only the edge
  proxy mounts, read-only. The first agent start after an upgrade that introduces this volume recreates the edge proxy container once
  (a few seconds without routing). Renewing is "upload the new certificate, select it on the domain, deploy"; the old one can be deleted
  once no service uses it. The control plane announces `certificate.expiring` at 30, 14, 7, 3, 1 and 0 days, so add a notification rule for it.
- **Config files** live in labelled Docker volumes (`wcws.io/config-mount`) named after their content, or in ConfigMaps and Secrets on
  Kubernetes. They can contain secrets, so they are removed with the workload even when volumes are kept. If a failed deployment left
  one behind, `docker volume ls --filter label=wcws.io/config-mount` shows it.
- **Published ports** are off until an organization admin enables them in Settings, Policy. On Kubernetes the host port is the NodePort
  and must be between 30000 and 32767. A node can narrow the policy with `allowPublishedPorts`, `allowPublishOnAllInterfaces` and
  `allowPrivilegedHostPorts` set to `false` under `policy` in its `agent.json`; it can never widen it.

## Hardening checklist

Control server

- [ ] SSH: keys only, no root login, restricted source addresses; automatic security updates on.
- [ ] Only ports 80, 443, 4443 (and SSH) reachable. Remember Docker bypasses `ufw`; use the cloud firewall or `DOCKER-USER`.
- [ ] 4443 limited to agent addresses where they are fixed.
- [ ] `.env` is mode 0600 and not in any repository, chat or ticket. `docker compose config` prints secrets: never paste its output.
- [ ] Backups run, are encrypted (`WCWS_BACKUP_AGE_RECIPIENT`), leave the server, and a restore was tested.
- [ ] The master key file is backed up separately from the database dumps, offline.
- [ ] Owner and admins have TOTP or passkeys; API keys are scoped and reviewed; roles follow least privilege.
- [ ] Postgres and the API port are not published (`docker compose ps` shows no `5432` or `4100` mapping).
- [ ] Containers keep their defaults: read-only root, `cap_drop: ALL`, `no-new-privileges`, resource limits. Review any
      override file for changes to these.
- [ ] Docker Engine, the kernel and the images are updated: build a new release regularly (it picks up base image
      fixes only when you bump the pinned digests in `deploy/Dockerfile.control-plane` and `scripts/package.sh`).
- [ ] `wcws audit-verify` is run on a schedule and after restores.

Agent servers

- [ ] The agent server is treated as root-equivalent for the control plane's operators (the `docker` group).
- [ ] Docker nodes are one trust domain per node: do not mix unrelated tenants on one node.
- [ ] Build capability (`--enable-build`) only on dedicated, disposable nodes if you build untrusted repositories.
- [ ] Kubernetes agents only on clusters dedicated to Berth.
- [ ] Certificate expiry tracked (365 days).

## Known limits

From `docs/THREAT-MODEL.md`, the ones that matter operationally:

- The master key on local disk protects against database leaks, not against root on the control server. Use KMS-backed
  storage for the key file or `WCWS_SECRET_KEY` if that matters to you.
- A node's agent can read the secrets of workloads scheduled on that node.
- Builds are not sandboxed beyond the container engine; use a dedicated build node for untrusted repositories.
- The Kubernetes agent has a ClusterRole that can read secrets and exec into pods cluster-wide: run it only on a dedicated
  cluster. Kubernetes database backups pass the database password in exec arguments (visible in the API server log).
- Docker nodes have no egress filtering between workloads and the LAN or cloud metadata endpoint.
- `secret:reveal` is not a hard boundary against someone who can deploy: a deployer can print a secret from a service.
- Agent certificates last 365 days and cannot be renewed in place. The agent's replay guard is in memory, so a restart
  reopens a 60 second replay window for commands captured in it.
- Passkey ceremonies and the Kubernetes add-server flow in the UI were not exercised end to end in the original build.
- The deployment tooling (compose stack, installer, agent package) was exercised on a workstation without Let's Encrypt,
  a real Linux server or the Kubernetes in-cluster agent. Do a staging-CA trial run (`WCWS_ACME_CA_SERVER`) before you rely on it.

## Production checklist

Before you rely on an instance, tick each line. Incident handling is in [RUNBOOK.md](RUNBOOK.md).

- **Sizing.** Control plane: 2 vCPU, 2 GB RAM, Postgres on 2 GB of fast disk to start (a busy instance with 50 services
  stores a few GB a year, mostly deployment logs, request logs and metrics, all trimmed by the retention jobs below).
  The compose file caps the control plane at 1 GB and Postgres at 1 GB; raise `mem_limit` before raising the pool.
  Keep `WCWS_DB_POOL_MAX` (default 10) times the number of API instances well below Postgres `max_connections` (100).
- **Ports.** 80 and 443 (UI, ACME) and 4443 (agents, mutual TLS) inbound; nothing else. Postgres has no published port.
- **DNS and TLS.** `WCWS_DOMAIN` resolves to the server before first start; try the Let's Encrypt staging CA first
  (`WCWS_ACME_CA_SERVER`). The API refuses `NODE_ENV=production` with an `http://` base URL on a public host.
- **Backups and the restore drill.** Run `backup-db.sh` from cron with `WCWS_BACKUP_AGE_RECIPIENT` set, copy the output off
  the server, and once a quarter restore the newest dump into a scratch Postgres and run `wcws audit-verify`. A backup you
  have not restored is a hope, not a backup.
- **Key backup.** The master key (`/data/keys/master.keys.json`) is stored apart from the database dump, offline, and a
  second person knows where. See "Why losing the master key loses every secret" above.
- **Upgrade and rollback.** `upgrade.sh` backs up first and keeps the old configuration under `rollback/`. Migrations only
  move forward and an older build refuses to start on a newer schema (`database schema is newer than this build`); to go
  back, restore the pre-upgrade dump.
- **Log rotation.** Docker keeps 5 x 10 MB per container; application files rotate daily or at 20 MB, 14 kept; agents
  rotate in `/var/lib/wcws-agent/logs`. Nothing else needs logrotate.
- **Agent certificate expiry.** Agent certificates last 365 days and cannot be renewed in place. Put each node's
  enrollment date in your calendar and re-enroll 30 days before; `wcws-agent status` prints the days left.
- **Permissions.** `/data` is mode 0700 owned by uid 10001; `.env` and key files are mode 0600. With `NODE_ENV=production`
  the API refuses to start if the key directory or key files are accessible to group or others.

## Monitoring signals and alerts

| Signal | Where | Alert when |
|---|---|---|
| `/readyz` | external HTTPS check | non-200 for 2 minutes (503 `draining` is a restart in progress, `failing` names a dead loop) |
| Container health | `docker events --filter event=health_status` | `control-plane` or `postgres` unhealthy |
| Restarts | `docker inspect -f '{{.RestartCount}}'` | more than 2 in an hour (crash loop: the log has `unhandled error, exiting`) |
| Disk | Docker data root, `pgdata`, `backups/` | above 80% |
| Postgres connections | `select count(*) from pg_stat_activity` | above 70% of `max_connections` |
| Slow statements | Postgres log (`log_min_duration_statement=1000`) | repeated entries for the same query |
| Offline nodes | UI Servers, or a notification rule on node events | any production node offline for 5 minutes |
| Failed deployments and backups | notification rules | any |
| Certificates | Traefik log, `openssl s_client` | fewer than 14 days left on the UI or gateway certificate, fewer than 30 on an agent |
| Backup freshness | newest file in `backups/` | older than 26 hours |

## Process lifecycle

- **Probes.** `/healthz` only says the process answers; use it for liveness. `/readyz` also needs the database, the deploy
  engine and the agent gateway, and answers 503 as soon as shutdown begins; use it for readiness and uptime checks.
- **Stop (SIGTERM).** The API stops accepting, refuses new requests on open connections, cuts live streams and terminals,
  gives running requests up to 10 s, stops the schedulers, aborts running deployments (they are marked interrupted at the next
  start), closes the agent gateway and the database pool, all under `WCWS_SHUTDOWN_TIMEOUT_SEC` (default 25). A step that
  hangs past the deadline is logged by name and the process exits 1. Keep `stop_grace_period` in compose longer (it is 30 s).
  The agent drains for up to 30 s and then exits 1; its systemd unit allows 45 s.
- **Crashes.** An uncaught exception or unhandled rejection is logged at fatal level with its origin, the log file is
  flushed and the process exits 1; the restart policy brings it back. Nothing is swallowed.
- **Start.** If Postgres is not up yet the API retries with backoff for `WCWS_DB_STARTUP_WAIT_SEC` (default 60) and then exits
  1 with `cannot reach PostgreSQL at host:port/db`. Wrong credentials fail at once. Migrations run under an advisory lock, so
  several instances may start together.

## Limits and retention

Request bodies: 64 KiB for `/api/auth`, 16 KiB for `/api/platform`, 4 MiB for tRPC, 1 MiB for webhooks, 200 MiB for archive
uploads, 32 MiB for one part of a database dump (a dump is at most 8 GiB, and an organization stores at most 24 GiB of them).
Live streams (SSE): `WCWS_MAX_STREAMS_PER_USER` (40) and `WCWS_MAX_STREAMS_PER_ORG` (200). The in-memory rate limiter
holds at most 50 000 buckets. One deployment stores at most 200 000 log lines or 32 MiB.

Database dumps uploaded for an import live under `<data>/dumps` until their import succeeded, at most 24 hours after the upload
ended (6 hours for an upload nobody finished). A part is refused when storing it would leave less than 2 GiB free on that disk.

An import job asks the Berth database to give up on its session when the job has vanished: on PostgreSQL through TCP keepalive
(`tcp_keepalives_idle=15`, `interval=5`, `count=3`, set for the session), on MySQL and MariaDB through `wait_timeout=300` for the
session. A session of a dead job that is still there after that was opened by an older version: end it with
`pg_terminate_backend(<pid>)` (it shows as `pg_restore` or `psql` in `pg_stat_activity`, waiting on `ClientRead`) or `KILL <id>`.

| Data | Kept | Setting |
|---|---|---|
| Deployment log lines | 30 days | `WCWS_RETENTION_DEPLOYMENT_LOG_DAYS` (0 = forever) |
| Webhook delivery ids | 14 days | `WCWS_RETENTION_WEBHOOK_DELIVERY_DAYS` |
| Sessions, verification challenges, enrollment tokens | until 7 days after expiry | fixed |
| Metric samples, request logs and aggregates, notification deliveries, schedule, backup and cleanup runs, uploads | trimmed by their own jobs | see the feature sections |
| Audit log | for ever, by design | see below |

**Audit growth and export.** The audit log is append-only and hash-chained, so rows are never deleted; expect roughly 1 KB per
mutation, a few MB a year for a team. To archive it, take the regular database dump (it is included) or export rows with
`psql -c "\copy (select * from audit_log order by seq) to 'audit.csv' csv header"` against the `wcws` database, keep the
file, and verify the chain first with `wcws audit-verify`. Do not truncate the table: the chain would no longer verify.

Resource limits and every `WCWS_*` setting above are read once at start; change `.env` and run `docker compose up -d`.

## Updates

See docs/DEPLOY.md ("Updates") and docs/RELEASING.md. Operations notes:

- Notification event `update.available` (Settings > Notifications, group Updates) fires once per newer verified release, for every organization. The sidebar version label shows an "update" badge to owners and admins.
- Agents follow the control plane (setting "Update servers automatically", on by default, stored in `updates.settings`). Every minute, starting two minutes after start, the control plane moves at most one server of the operator organization to the agent package of the release it runs. It waits while the control plane itself is being updated, while a server is restarting into the new agent (10 minutes at most), and for a server with a running command, a deployment that has not ended or a running database import. A server that did not take the update stops the rollout for that version and fires `update.agent_failed` once; it resumes when that server reports the new version. Each command is audited as `update.agent` with actor `agent-updates`.
- From the moment `agent.update` is sent until the agent connects again (4 minutes at most), the gateway refuses new commands for that node with `AGENT_OFFLINE`, except reads.
- Permissions: `platform:read` (owners, admins) sees the page and runs Check now (6 per 10 minutes); `platform:update` (owners only) edits the source, installs control plane updates (3 per 10 minutes) and updates agents (10 per 10 minutes). All are audited (`update.check`, `update.configure`, `update.apply`, `update.agent`).
- Status files: `<install dir>/updates/status.json` (host updater, read by the UI), `updater.json` (written at install, tells the UI the updater exists), `manifest-url` (hint from the UI). History is kept in the database (last 30).
- Journal: `journalctl -u wcws-updater`, `journalctl -u wcws-agent-swap`. Daily unattended run: `systemctl list-timers wcws-updater-auto`.
