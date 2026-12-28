# Runbook

Short procedures for the incidents you are most likely to meet. All commands run on the control plane server in the
install directory (`/opt/wcws-control`). Background is in [OPERATIONS.md](OPERATIONS.md).

First look, always: `docker compose ps`, `docker compose logs --tail 100 control-plane`, and
`curl -s https://<domain>/readyz` (the body names the failing part: `database: down`, or `failing: [...]`).

## Agent offline

Symptom: a node shows offline in the UI; deployments to it fail with "node offline".

1. On the node: `systemctl status wcws-agent`, `journalctl -u wcws-agent -n 100`.
2. Not running: `systemctl restart wcws-agent`. Crash loop: read the log for `unhandled error, exiting` or a Docker error
   (`docker info` must work as the `wcws-agent` user).
3. Running but not connected: can the node reach `https://<domain>:4443`? (`openssl s_client -connect <domain>:4443`). A
   firewall or DNS change is the usual cause. The agent retries with backoff up to every 60 s, so it reconnects on its own.
4. `wcws-agent status --data-dir /var/lib/wcws-agent` shows the certificate expiry. Expired: create a new enrollment token
   in the UI and re-enroll (the old node entry is revoked and replaced).
5. Workloads keep running while the agent is down; only control is lost.

## Deploy stuck

Symptom: a deployment sits in `queued`, `building` or `deploying`.

1. Queued: only one deployment per service runs at a time, so look for an older one that is still active. Cancel it in the UI.
   Also check `/readyz` for `failing: [deploy-engine]`; if so restart the control plane.
2. Building or deploying: open the live log. No output for minutes usually means the node is offline (see above) or a
   build is waiting on the network. Cancel and retry.
3. After a control plane restart, deployments that were running are marked failed ("Interrupted: the control plane
   restarted"); the node may have finished the rollout. Check the service status, then deploy again.
4. Still stuck after cancel: `docker compose restart control-plane`. State is in the database, nothing is lost.

## Database down

Symptom: `/readyz` returns 503 with `database: down`; the UI shows errors.

1. `docker compose ps postgres`, `docker compose logs --tail 100 postgres`.
2. Out of disk is the usual cause (see "Disk full"). Fix it, then `docker compose restart postgres`.
3. The API does not need a restart: its pool reconnects. If it was started while Postgres was down it retried for
   `WCWS_DB_STARTUP_WAIT_SEC` and exited with `cannot reach PostgreSQL`; `docker compose up -d` starts it again.
4. `password authentication failed` after changing `WCWS_DB_PASSWORD` in `.env`: the database user keeps the old password.
   Put the old value back, or change it inside Postgres (`ALTER USER wcws PASSWORD '...'`) and then in `.env`.
5. Corruption or a lost volume: restore the latest dump (OPERATIONS.md, "Restore"), including the master key if it was lost.
6. `database schema is newer than this build`: you started an older release against a database a newer one migrated.
   Start the newer release, or restore the pre-upgrade dump.

## Disk full

1. `df -h`, `docker system df`, `du -sh /opt/wcws-control/backups`.
2. Cheapest first: old files in `backups/` (keep the newest and everything off-server), `docker image prune` for unused
   images, rotated container logs (`/var/lib/docker/containers/*/*-json.log.*`).
3. The largest database tables are normally deployment logs, request logs and metric samples. Shorten
   `WCWS_RETENTION_DEPLOYMENT_LOG_DAYS` in `.env` and `docker compose up -d`; the retention job deletes in chunks within the
   hour. Disk space returns to the OS only after `VACUUM FULL` (it locks the table) or a dump and restore.
4. Never delete anything under the `pgdata` or `data` volumes by hand. The audit log is never trimmed; see OPERATIONS.md.
5. On a node: the Servers page, tab Resources, shows Docker disk use and offers a previewed prune.

## Lost master key

The master key decrypts every stored secret (registry and git credentials, environment secrets, backup destinations, DNS
and SSO credentials).

1. Look for a copy: the offline copy, `wcws-masterkey-*.json(.age)` from `backup-db.sh`, a `WCWS_SECRET_KEY` value in your
   password manager. The file lives at `/data/keys/master.keys.json` in the `data` volume.
2. Found it: put it back (OPERATIONS.md, "Restore" step 4), `chmod 600` it, `docker compose restart control-plane`, and run
   `docker compose exec control-plane wcws doctor`.
3. Not found: the encrypted values are unrecoverable. Users, projects, services and deployment history are intact, but
   every secret must be entered again, and every backup destination, registry, git provider and DNS or SSO credential
   recreated. Create the new key by starting the control plane with an empty `/data/keys`, then back it up at once.

## Certificate expiry

- **UI certificate (Traefik, Let's Encrypt).** Renews itself about 30 days before expiry. If it does not: `docker compose
  logs traefik | grep -i acme`; typical causes are port 80 blocked, DNS no longer pointing at the server, or the rate limit.
  Fix the cause and `docker compose restart traefik`.
- **Gateway certificate (port 4443).** The control plane renews it within 30 days of expiry. Agents trust the CA, not the leaf,
  so no agent action is needed.
- **Agent certificates (365 days).** Cannot be renewed in place. Before expiry, create an enrollment token and re-enroll
  the node (`install-agent.sh` keeps the program files; remove `/var/lib/wcws-agent/agent` first). An expired agent cannot
  connect; its workloads keep running.
- **Custom certificates** added in the UI notify before expiry when a notification rule for certificates is set.

## After any incident

Run `docker compose exec control-plane wcws doctor` and `wcws audit-verify`, write down what happened, and add the alert that
would have caught it sooner to OPERATIONS.md, "Monitoring signals and alerts".

## A control plane update failed

1. Settings > Updates > Progress, or `sudo wcws-updater status`, shows the state: `failed` (nothing changed, the message says why: signature, digest, downgrade, backup), `rolled_back` (the new version was not healthy; the previous images and compose file are running again) or `healthy`.
2. `journalctl -u wcws-updater -n 100` has the full log. `docker compose logs --tail 100 control-plane` in the install directory shows why the new version failed.
3. UI unreachable after a failed rollback: `sudo wcws-updater rollback --yes` (uses `<install dir>/rollback/<version>-<time>`; the old images stay loaded). If the new version already migrated the database in an incompatible way, restore the dump from `<install dir>/backups` (docs/OPERATIONS.md, Restore) before starting the old version.
4. "refusing ... downgrade", "signature does not match", "does not match the SHA-256": expected refusals; check you pinned the right key and that the release was published whole. Never bypass by editing the pin on a server you do not control.
5. A node did not come back after Update agent: it rolled itself back after 2 minutes; see `journalctl -u wcws-agent-swap` and `/var/lib/wcws-agent/updates/result.json` on the node.
