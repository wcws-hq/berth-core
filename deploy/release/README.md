# Berth release (control plane)

Everything needed to run Berth on one Linux server (amd64 or arm64, see `ARCH`) with Docker, without pulling any image
and without internet access for our own images (Let's Encrypt still needs the server to be reachable from the
internet on port 80). Use is governed by `LICENSE`; third-party licences are in `THIRD_PARTY_NOTICES.md`.

| File                                             | Purpose                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `images.tar`                                     | control plane, Postgres 17 and Traefik images (`docker load`)                            |
| `docker-compose.prod.yml`, `traefik/dynamic.yml` | the stack                                                                                |
| `.env.example`                                   | settings reference; `install.sh` creates the real `.env`                                 |
| `install.sh`, `ui.sh`                            | preflight, licence acceptance, install into `/opt/wcws-control`, generate secrets, start |
| `upgrade.sh`                                     | back up, load new images, restart, health check, rollback instructions                   |
| `backup-db.sh`                                   | database dump and master key copy (age-encrypted when a recipient is set)                |
| `berth.sh`, `uninstall.sh`                       | the `berth` command (`status`, `update`, `backup`, `logs`, `uninstall`)                  |
| `wcws-updater.sh`, `systemd/`                    | the host updater for signed releases                                                     |
| `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`    | licence and notices                                                                      |
| `SHA256SUMS`                                     | checksums of every file above                                                            |

## Install

Normally you do not unpack this by hand: `curl -fsSL https://<your get domain>/install | sudo sh` downloads,
verifies and runs it. By hand, with Docker Engine 24+ (the installer offers to install it), a DNS name pointing at
this server, and these ports open: 80 and 443 (UI and certificate), 4443 (agents):

```bash
tar xzf berth-control-<version>-linux-<arch>.tar.gz
cd berth-control-<version>
sudo ./install.sh --domain control.example.com --email ops@example.com
```

The installer shows the licence and asks you to accept it (`--accept-license` without a terminal), checks the
server, asks for confirmation (`--yes` without a terminal), and prints the setup link. Open it, create the owner
account, then add servers from the UI (Servers, Add server).

## Upgrade

`sudo berth update`, or Settings > Updates. By hand: copy a newer release to the server, extract it, then
`sudo ./upgrade.sh`. It takes a database backup first and prints how to roll back. A release with a new licence
version asks you to accept it first (`--accept-license`).

## Back up

`sudo berth backup` (or `sudo /opt/wcws-control/backup-db.sh`). Put an age public key in `WCWS_BACKUP_AGE_RECIPIENT`
in `/opt/wcws-control/.env` to encrypt the dump and the master key copy. Without the master key a database backup
cannot recover any stored secret.

Full guides: `docs/DEPLOY.md` and `docs/OPERATIONS.md` in the repository.
