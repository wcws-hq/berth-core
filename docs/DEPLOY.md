# Deploying Berth on a dedicated server

This guide installs the control plane (API, web UI, agent gateway) on one Linux server and connects Docker
servers and Kubernetes clusters to it. Day-two work (backups, restore, key rotation, monitoring) is in
`docs/OPERATIONS.md`.

```
 browser ──https 443──▶ Traefik ──http──▶ control plane (4100, internal) ──▶ Postgres (internal network only)
 agents  ──mTLS 4443───────────────────▶ control plane gateway (published directly, never terminated by Traefik)
```

Three containers run on the control server: `postgres`, `control-plane` and `traefik`. None of them mounts the
Docker socket. They run with a read-only root filesystem, all capabilities dropped and `no-new-privileges`. The
only writable places are named volumes (`pgdata`, `data` for keys and logs, `acme` for certificates) and tmpfs.

Everything is built on your workstation and copied over. The server never pulls or builds our images, so it does
not need access to a registry for them. (Let's Encrypt still has to reach the server on port 80.)

## 1. Requirements

Control server

- Linux amd64 or arm64, 2 vCPU and 2 GB RAM minimum (the containers are limited to 1 GB each for the control plane and
  Postgres), 20 GB disk.
- Docker Engine 24 or newer with the Compose v2 plugin (`docker compose version`). The one-command installer installs it
  from your distribution's packages when it is missing (after asking). Nothing else: no Node.js, no git, no registry
  access for our images.
- Root (the installer needs it to set up Docker, the firewall rules and the systemd units).
- `curl`, `tar`, `gzip` and `bash` for the one-command installer; `openssl` 3 and `jq` for the signature check and the
  host updater (the installer tells you what is missing).

Workstation that builds the release (your Mac)

- Docker Desktop with buildx, Node 24 or newer, `curl`, internet access. Apple Silicon is fine; the default build is
  `linux/amd64` (emulated, so the first build takes several minutes), and `--arch arm64` builds natively.

Agent servers (the machines that run your apps)

- Linux amd64 or arm64 with systemd and util-linux (`setpriv`). For Docker nodes: Docker Engine. For builds from git
  (`--enable-build`): `git`. The agent package carries its own Node.js.

## 2. DNS

Create an `A` (and `AAAA` if the server has IPv6) record for the name you will use, for example
`control.example.com`, pointing at the control server. Agents connect to the same name on port 4443, and the
Let's Encrypt HTTP challenge needs it to resolve to this server before the first certificate request.

Apps you deploy to a Docker server use their own domains (a wildcard record pointing at that app server works
well); they are unrelated to the control plane name.

## 3. Firewall

| Where | Port | Direction | Why |
| --- | --- | --- | --- |
| Control server | 80/tcp | inbound from anywhere | Let's Encrypt HTTP challenge and redirect to https |
| Control server | 443/tcp | inbound | the web UI |
| Control server | 4443/tcp | inbound from your agents (anywhere if they are not on fixed IPs) | agent gateway, mutual TLS |
| Control server | 22/tcp | inbound from your admin addresses | SSH |
| Control server | 443/tcp out to `acme-v02.api.letsencrypt.org` | outbound | certificates |
| Agent server | 4443/tcp out to the control server | outbound | the agent connects out; it listens on nothing for the control plane |
| Agent server | 80/tcp and 443/tcp | inbound | the edge proxy the agent starts for your apps |

Postgres (5432) and the API port (4100) are never published. Do not open them.

Docker publishes ports by editing iptables itself, so rules in `ufw` or `firewalld` do not restrict published
container ports. Restrict 4443 at your cloud firewall or in the `DOCKER-USER` chain if you want it limited to known
agent addresses. To bind the three published ports to one address only, set `WCWS_PUBLISH_ADDR` in `.env`.

## 4. Build the release (on your Mac)

```bash
# Run from the root of your Berth checkout.
scripts/package.sh [--arch amd64|arm64|all]        # control plane: dist-release/berth-control-<version>-linux-<arch>.tar.gz
scripts/package-agent.sh [--arch amd64|arm64|all]  # agent:         dist-release/berth-agent-<version>-linux-<arch>.tar.gz
```

`package.sh` builds the control plane image for the chosen architecture (amd64 by default), pulls Postgres 17 and
Traefik by pinned digest for it, saves all three into `images.tar`, and writes the release directory with checksums.
`package-agent.sh` builds the agent bundle and its Linux production `node_modules` in a container for that
architecture, downloads the official Node.js 24 Linux tarball and verifies its SHA-256 against both a pin in the script
and nodejs.org's `SHASUMS256.txt`, and fails if any native addon is present. Each script also writes a `.tar.gz.sha256`
file next to the archive, refuses to finish when `scripts/verify-release-contents.sh` finds source, source maps, `.env`
files or keys in what it built, and writes the `install` and `agent` bootstrap scripts. Publishing them with the signed
manifest is described in `docs/RELEASING.md`.

Both scripts are safe to re-run. To build a different version label set `WCWS_RELEASE_VERSION`; the default is the
version in `package.json`.

## 5. Install the control plane

Use the installer from a trusted publisher. Replace `get.example.com` with that publisher's host.
The bootstrap contains the release verification key. Check the script and key against a trusted copy
before running as root. To publish your own builds, see [Releasing](RELEASING.md).

```bash
curl -fsSL https://get.example.com/install | sudo sh
# unattended:
curl -fsSL https://get.example.com/install | sudo sh -s -- --domain control.example.com --email ops@example.com --yes --accept-license
```

The bootstrap verifies the release signature (Ed25519, `openssl` 3) and the SHA-256 of the package, unpacks it and starts
the installer, which shows a preflight table (OS, CPU, RAM, disk, Docker and Compose, OpenSSL, ports 80/443/4443, whether
the DNS name points at this server), asks you to accept the licence and confirm the plan, then installs. Without a
terminal it needs `--accept-license` and `--yes`.

Installing from a package you copied yourself works the same way. Check it against the checksum you computed on the Mac
(over a channel you trust), unpack it and run the installer inside:

```bash
scp dist-release/berth-control-0.1.0-linux-amd64.tar.gz dist-release/berth-control-0.1.0-linux-amd64.tar.gz.sha256 admin@control.example.com:
ssh admin@control.example.com
sha256sum --check berth-control-0.1.0-linux-amd64.tar.gz.sha256
tar xzf berth-control-0.1.0-linux-amd64.tar.gz
cd berth-control-0.1.0
sudo ./install.sh --domain control.example.com --email ops@example.com
```

`install.sh`:

1. verifies every file against `SHA256SUMS`, shows the licence and records your acceptance (version and time) in `/opt/wcws-control/license-accepted`,
2. asks for the domain and email when they were not given (validated), runs the preflight checks and stops with a clear
   message when something is wrong, before changing anything,
3. installs Docker from the distribution's packages if it is missing and you agree (apt or dnf; otherwise it prints the manual
   instructions), and offers to open ports 80, 443 and 4443 in `ufw` or `firewalld` when one of them is active,
4. copies the compose file (as `compose.yaml`), the Traefik config and the scripts to `/opt/wcws-control` (`--dir` to change),
5. creates `/opt/wcws-control/.env` with mode 0600 and generates the database password (the master key and the
   session secret are generated by the control plane itself on first start and live in the `data` volume),
6. `docker load`s the three images, runs `docker compose up -d` and waits until the control plane reports healthy,
7. sets up the update service (systemd) and the `berth` command (`berth status | update | backup | logs | uninstall`),
8. prints the one-time setup link by running `wcws setup-token` inside the container, and the next steps.

Every command's output is kept in `/opt/wcws-control/logs/install-<time>.log`. The installer prints no secret other than
the setup link. Running it again keeps the existing `.env` and secrets and upgrades or repairs in place (a database backup
is taken first when the version changes). `--plain` gives plain ASCII output; colour and animation are off automatically
when output is not a terminal or `NO_COLOR` is set.

Remove it with `sudo berth uninstall` (data stays) or `sudo berth uninstall --purge`.

The settings are in `/opt/wcws-control/.env` (documented in `.env.example`). To keep a local change across upgrades,
put it in `/opt/wcws-control/compose.override.yaml`; the scripts pick that file up automatically. For example,
to take the master key from the environment instead of the key file, add `WCWS_SECRET_KEY` under
`services.control-plane.environment` (then `wcws rotate-keys` is not available; see OPERATIONS.md).

## 6. First login

1. Open the setup link: `https://control.example.com/setup#token=...`. Traefik requests the certificate as soon as it
   starts, so allow up to a minute after the first install. If your browser shows a certificate warning, set
   `WCWS_ACME_CA_SERVER` to the staging CA while you sort out DNS and the firewall, then remove it (section 9).
2. Create the owner account. Setup closes permanently when it completes. Add a TOTP or passkey to the owner right away.
3. If you lost the link before using it: `cd /opt/wcws-control && docker compose exec control-plane wcws setup-token`.
4. Check the platform: `docker compose exec control-plane wcws doctor`. The `port 4443` line reflects the public
   gateway port as seen from inside the container and is informational.

Behind the proxy the app runs with `WCWS_BASE_URL=https://<domain>` (session cookies get the `Secure` flag, HSTS is
sent, `upgrade-insecure-requests` and a strict CSP are set, the Origin check trusts only that origin) and
`WCWS_TRUST_PROXY=true`, so audit and rate-limit records show the real client address Traefik appended to
`X-Forwarded-For`. Only Traefik can reach the API port, which is what makes trusting that header safe: do not publish
port 4100.

## 7. Add a Docker server

1. In the UI: Servers, Add server, runtime Docker, a name. Copy the join token. It is single use and expires after
   15 minutes.
2. On the new server, as root, run the node installer. It asks for the join token with hidden input, verifies the
   signed agent package for this server's CPU and installs it:

   ```bash
   curl -fsSL https://get.example.com/agent | sudo sh
   ```

   Or from a package you copied yourself:

   ```bash
   tar xzf berth-agent-0.1.0-linux-amd64.tar.gz && cd berth-agent-0.1.0-linux-amd64
   sudo ./install-agent.sh # add --enable-build to allow git builds
   ```

   For unattended installation, inject `BERTH_JOIN_TOKEN` into the installer's environment from a secret store
   and pass `--yes --accept-license`. Never paste a token into a shell command.
   The UI shows a `wcws-agent enroll` command for a machine that already has the agent
   binary. The packaged installer (`deploy/agent`, built by `scripts/package-agent.sh`) is the easier route on a fresh
   server because it also sets up the user and the systemd service. Either way the token stays in the environment (or
   the installer prompts for it): a token on a command line is visible to other users of the machine and lands in
   shell history.
3. The installer creates the `wcws-agent` user, installs the agent under `/opt/wcws-agent` with its own Node.js,
   enrolls (pinning the control plane CA from the token) and enables the `wcws-agent` systemd service. The node turns
   online in the UI within seconds and the control plane starts the edge proxy (Traefik) on it. The unit runs as the
   `wcws-agent` user with `NoNewPrivileges`, `ProtectSystem=strict` (writable: `/var/lib/wcws-agent` only),
   `PrivateTmp`, no capabilities, and `docker` as the only supplementary group. Docker group membership is root
   equivalent on that host: it is what lets the agent run containers. Treat the agent server accordingly.
4. Check: `systemctl status wcws-agent`, `journalctl -u wcws-agent -f`,
   `sudo -u wcws-agent /opt/wcws-agent/bin/wcws-agent status --data-dir /var/lib/wcws-agent`.

The control plane tells Docker nodes to run their edge proxy on ports 80 and 443 (`WCWS_EDGE_HTTP_PORT` and
`WCWS_EDGE_HTTPS_PORT` in `.env`). Those ports are taken by Traefik on the control server, so do not enroll an
agent on the control server itself unless you change those two values (and only then). Use a separate server for apps.

Upgrade an agent by running `install-agent.sh` from a newer package; the existing enrollment is kept. Remove one
with `sudo ./uninstall-agent.sh` (`--purge` also deletes the node identity). Delete the node in the UI as well, which
revokes its certificate. Workloads it started keep running until you remove them.

## 8. Add a Kubernetes cluster

The agent talks to the Kubernetes API with a ServiceAccount. Read the residual risk in
`docs/THREAT-MODEL.md` first: the agent's ClusterRole can read secrets and exec into pods cluster-wide, so use a cluster
dedicated to Berth.

### Kubeconfig mode (the agent runs on a Linux host that can reach the API server)

1. Install an ingress controller of class `traefik` in the cluster (the agent only verifies it exists;
   `deploy/k8s/traefik-values.yaml` is a Helm values file written for the kind dev cluster, so switch
   `service.spec.type` to `LoadBalancer` for a real cluster).
2. Create the agent identity with the repository's RBAC file and a long-lived token for its ServiceAccount:

   ```bash
   kubectl apply -f deploy/k8s/agent-rbac.yaml
   kubectl -n wcws-system apply -f - <<'EOF'
   apiVersion: v1
   kind: Secret
   metadata:
     name: wcws-agent-token
     annotations:
       kubernetes.io/service-account.name: wcws-agent
   type: kubernetes.io/service-account-token
   EOF
   ```

3. Build a kubeconfig that holds only that identity:

   ```bash
   SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
   CA="$(kubectl -n wcws-system get secret wcws-agent-token -o jsonpath='{.data.ca\.crt}')"
   TOKEN="$(kubectl -n wcws-system get secret wcws-agent-token -o jsonpath='{.data.token}' | base64 -d)"
   umask 077
   cat > agent.kubeconfig <<EOF
   apiVersion: v1
   kind: Config
   clusters: [{name: prod, cluster: {server: "$SERVER", certificate-authority-data: "$CA"}}]
   users: [{name: wcws-agent, user: {token: "$TOKEN"}}]
   contexts: [{name: wcws, context: {cluster: prod, user: wcws-agent}}]
   current-context: wcws
   EOF
   ```

4. In the UI choose Add server, runtime Kubernetes, and copy the token. On the host that reaches the cluster:

   ```bash
   sudo ./install-agent.sh --runtime kubernetes --kubeconfig ./agent.kubeconfig --context wcws
   shred -u agent.kubeconfig      # the installer keeps its own 0600 copy at /etc/wcws-agent/kubeconfig
   ```

   The agent never falls back to your ambient `~/.kube/config`: it uses only the file you give it. The unit for the
   Kubernetes runtime has no `docker` group.

### In-cluster mode (the agent runs as a pod in the cluster)

The agent supports this: with `--runtime kubernetes` and no `--kubeconfig`, it detects `KUBERNETES_SERVICE_HOST` and
uses the pod's ServiceAccount (`wcws-agent` in `wcws-system`, bound to the ClusterRole in `agent-rbac.yaml`).
We do not ship an agent image or pod manifest, and this path was not exercised end to end for this release. To use it you
would build an image from the agent package (a `FROM` of a Node 24 base, `COPY app/ /opt/wcws-agent/`, run as a
non-root user, `ENTRYPOINT ["node", "/opt/wcws-agent/main.mjs"]`), enroll once from a one-off pod with a
persistent volume mounted at the data directory (`WCWS_JOIN_TOKEN` in the pod's environment, `enroll --runtime
kubernetes --data-dir /data`), then run a single-replica Deployment with the same volume, `run --data-dir /data`, and
`automountServiceAccountToken: true` (the RBAC file sets it to false on the ServiceAccount, so the pod spec must
turn it on). Without a persistent volume the agent loses its certificate on every restart.

## 9. TLS

- **UI certificate.** Traefik obtains and renews a Let's Encrypt certificate for the domain on its own using the HTTP-01
  challenge on port 80. Certificates and the ACME account are in the `acme` volume. Renewal needs port 80 open and the
  name pointing at the server, permanently. Minimum TLS version is 1.2 and SNI is strict. To test with the staging CA
  set `WCWS_ACME_CA_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory` in `.env`, then
  `docker compose up -d`; to switch back, remove the line, `docker compose stop traefik`,
  `docker volume rm wcws-control_acme`, `docker compose up -d` so staging certificates are not reused.
- **Agent gateway certificate.** Port 4443 is not terminated by Traefik. The control plane serves a certificate from its
  own CA, issued for `WCWS_DOMAIN`, `localhost` and `127.0.0.1` (the host comes from `WCWS_GATEWAY_URL`), and renews
  it automatically well before it expires. Agents do not trust public CAs for this connection: they pin the CA
  fingerprint carried in their join token, which is what protects enrollment from a man in the middle. If you change
  `WCWS_DOMAIN` later, the gateway certificate is re-issued for the new name on the next start, but existing agents keep
  the old gateway address stored at enrollment, so keep the old name resolving or re-enroll them.
- **Your own certificate.** Replace the `certResolver` use in `traefik/dynamic.yml` with a `tls.certificates` entry and mount
  the files through `compose.override.yaml`. Not exercised here.

## 10. Upgrade

On the Mac build the new version (bump `version` in `package.json` or set `WCWS_RELEASE_VERSION`), copy the archive over,
extract it, and run:

```bash
sudo ./upgrade.sh
```

It verifies checksums, takes a database backup, saves the current compose file, Traefik config and `.env` under
`/opt/wcws-control/rollback/<old version>-<time>/`, loads the new images, restarts the stack, waits for the control plane and
Traefik to be healthy and prints the rollback commands. Database migrations run automatically when the new control
plane starts. Upgrade the control plane first, then the agents.

Old images stay loaded; remove them when you are sure (`docker image rm wcws/control-plane:<old>`).

## 11. Roll back

If the new version does not become healthy, `upgrade.sh` exits with the commands below. To roll back later:

```bash
cd /opt/wcws-control
cp rollback/<old>-<time>/compose.yaml compose.yaml
cp rollback/<old>-<time>/traefik/dynamic.yml traefik/dynamic.yml
cp rollback/<old>-<time>/.env .env
docker compose up -d
```

Migrations only move forward. If the newer version already migrated the database, the old version may refuse to run
against it: restore the pre-upgrade dump first (procedure in OPERATIONS.md, "Restore"). The master key does not change
during an upgrade.

## 12. Uninstall

```bash
cd /opt/wcws-control
docker compose down            # keeps the volumes (data, database, certificates)
docker compose down --volumes  # destroys them, including the master key: only after a verified backup
```

## 13. Production checklist

Before you call the installation production, work through "Production checklist" in [OPERATIONS.md](OPERATIONS.md)
(sizing, ports, DNS and TLS, backups and a restore drill, key backup, upgrade and rollback, monitoring and alerts, log
rotation, agent certificate expiry) and keep [RUNBOOK.md](RUNBOOK.md) where the on-call person can find it. Two details
specific to the compose file: the control plane runs as uid 10001 on a read-only root filesystem with only `/data` and
`/tmp` writable, and `stop_grace_period` (30 s) must stay longer than `WCWS_SHUTDOWN_TIMEOUT_SEC` (25 s).

## Updates

Releases are signed (docs/RELEASING.md). Settings > Updates shows the installed version, checks the manifest (daily, or Check now), shows release notes and, for owners, installs the update. The control plane has no Docker access: it writes `<install dir>/updates/request.json` (version and manifest digest only). `wcws-updater.path` (systemd, installed by `install.sh`) starts `wcws-updater apply --from-request` as root, which downloads and verifies the manifest and package itself against the pinned key, refuses downgrades, then runs the new release's `upgrade.sh --auto-rollback`: database backup, `docker load`, `docker compose up -d`, wait for `/readyz`, automatic rollback to the previous images and compose file when it is not healthy.

Host CLI (needs root for `.env` and Docker): `sudo wcws-updater check | apply [--yes] | rollback | status | auto on|off | selftest`. `apply --allow-downgrade --version V --url <older manifest>` is the only way to go back; migrations only move forward, so restore a backup if the schema is incompatible. Unattended mode is opt-in: `sudo wcws-updater auto on` (daily, minor and patch releases of your channel only).

Settings: `WCWS_UPDATE_MANIFEST_URL` and `WCWS_UPDATE_CHANNEL` in `.env` (they win over the UI and are what the host updater uses); otherwise the UI saves a URL hint the host accepts only if it is a plain https DNS name. Install with `./install.sh --update-url https://.../release.json` to pin it on the host. Needs about three times the package size free under `<install dir>/update-work`. Servers installed before the updater existed: run `./install.sh` once from a new release.

### Updating agents

Servers and Server pages show "Agent update available" per node (against the agent package of the release the control plane already runs). Owners press **Update agent**: the control plane sends a signed `agent.update` command, the agent downloads the signed manifest and package from the control plane over its mTLS channel (never from the internet), verifies signature and SHA-256 with its pinned key, refuses downgrades, stages the files and `wcws-agent-swap.path` starts a root helper that re-verifies, swaps `app/` and `node/` (kept as `.prev`) and restarts the service; if the new agent has not connected within 2 minutes it puts the old files back (`journalctl -u wcws-agent-swap`). Agents installed before this feature, or without OpenSSL 3/jq/tar, show "cannot self-update": reinstall once with `install-agent.sh`. Kubernetes in-cluster agents cannot self-update: change the image tag or re-apply the manifest of the new release.

With "Update servers automatically" on (Settings > Updates, the default), nobody has to press the button: the control plane sends the same command by itself, to one server at a time, once it runs the release and the server is free (docs/OPERATIONS.md, "Updates"). The button and the automatic update both refuse a server with a running command, deployment or database import, and the gateway keeps new work away from the server until its agent is connected again.
