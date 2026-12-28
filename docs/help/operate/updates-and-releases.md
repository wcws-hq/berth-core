---

title: Updates, releases and signatures
summary: See when a new version is available, install it from the dashboard or the command line, update the agents, and understand how signed releases keep updates trustworthy.
order: 150
tags: [updates, releases, signing, rollback]
audience: intermediate
---

{{app}} can check for new versions, show you what changed, and install the update for you, with a database backup first and an automatic rollback if the new version does not start properly. This guide explains how that works from the user's side, and what protects you from a fake update.

For a short version of the same task, see [Update the software](../getting-started/update-the-software.md).

## What you need

- To look: the owner or admin role, in the organization that runs this instance (the one created when the instance was set up).
- To install or change where releases come from: the owner role in that same organization. Updates apply to the whole instance, so the owner of any other organization on a shared instance is refused with a clear message and does not see the Updates page. On an instance with a single organization nothing changes.
- The manifest address must name a host that resolves to a public address. The updater, which runs as root, refuses a host that resolves to a loopback, private, link-local or cloud metadata address, checks the address once and connects to exactly that address, and does the same for every redirect.
- A control server installed with the updater. Fresh installs include it. A server installed before the updater existed needs `./install.sh` run once from a newer release, as root.
- On the control server: systemd, OpenSSL 3.0 or newer, `curl`, `jq`, `tar` and `sha256sum`. Debian 11 and older are not enough, because their OpenSSL is too old. The installer checks all of this and skips the updater with a warning when something is missing.
- Free disk space of about three times the package size, under `/opt/wcws-control/update-work`.
- A release address (the "manifest URL") where your releases are published. Whoever builds your releases gives you this.

## How trust works, in plain words

A release is a set of files on a web server: the control plane package, the agent package, and a small description file called the manifest. The manifest lists every file with its size and a fingerprint (SHA-256).

The publisher signs the manifest with a private key that is kept offline. The matching public key is built into {{app}} when it is built, in the control plane image, the control plane package and the agent package. Before anything is installed, {{app}} checks that:

- the signature on the manifest matches a key it already carries,
- every downloaded file has the size and fingerprint named in that signed manifest,
- the version is not older than the one installed (downgrades are refused),
- the manifest is for your chosen channel and has not passed its expiry date, if it has one.

This means the web server that hosts the files does not have to be trusted. If someone breaks into it, they still cannot make your installation accept a fake update, because they do not have the signing key. The only thing that can go wrong is the signing key itself being stolen, which is why it is kept offline.

> **Warning:** A build that carries no public key refuses every update. In the dashboard this shows as the badge **No release key** with the text "This build pins no release public key, so every update is refused." If you build {{app}} yourself, create the signing key and paste the public half into `deploy/release-public-key.pem` before you build. The steps are in `docs/RELEASING.md`.

## See what is available

1. Open **Settings** and choose the **Updates** tab.
2. The **Status** block shows your installed version (for example `v0.1.0`) and a badge: **Up to date**, **Update available**, **Update required**, **Blocked**, **Not configured**, **Not checked yet**, **Check failed** or **No release key**.
3. Click **Check now** to look for a release. {{app}} also checks about every six hours when **Check automatically** is on, and shows a bar at the top of every page when a newer release is found. Anyone with read access can press **Check now**, a few times per ten minutes.
4. When a release exists, a block titled **Release** with the version number shows its channel, publish date, release notes and **Migration notes**, and lists its files with their fingerprints.

The sidebar also shows a small "update" badge next to the version, to owners and admins.

If you set up a notification rule with the event **Update available**, a message is sent once for every newer verified release. See [Get alerts in Slack, email and more](notifications.md).

## Choose where releases come from

In the **Source** block:

- **Manifest URL**: the address of the release manifest, for example `https://releases.example.com/wcws/release.json`. It must be https. If the server's own settings fix this address (the setting `WCWS_UPDATE_MANIFEST_URL`), the field says so and cannot be changed here.
- **Channel**: **stable** or **beta**. A manifest for the other channel is refused. Unattended updates never cross a major version.
- **Check automatically**: turns the automatic check on or off.

Click **Save source**. Only owners can change these.

## Install an update from the dashboard

1. On the **Updates** tab, click **Update now**. It is enabled only for owners, when a newer verified release exists, and when no update is already running.
2. Read the confirmation. The control plane restarts, so the dashboard is unavailable for a short time, usually under a minute. A database backup is taken first, and if the new version does not become healthy, the previous version is put back automatically.
3. Confirm.

The **Progress** block follows the steps: Waiting for the host updater, Checking the release, Downloading, Verifying signature and digests, Backing up the database, Loading images, Restarting, Migrating the database, Healthy. The page keeps trying while the dashboard restarts, so you can leave it open.

Below it, **History** lists the last updates.

### What really happens

The control plane has no access to Docker and no way to run commands on the host, on purpose. When you press **Update now** it writes a small request file that names only a version and a manifest fingerprint. A separate program on the host, `wcws-updater`, which runs as root and is started by a systemd path unit (`wcws-updater.path`), notices the file. It downloads and verifies the manifest and the package again by itself, using the public key it already trusts, and then runs the upgrade script with automatic rollback. A compromised dashboard can therefore only ask for a genuine, newer, signed release.

If the page says "The host updater has not started", check `systemctl status wcws-updater.path` on the server.

## Update from the command line

On the control server, as root:

```bash
sudo wcws-updater check            # fetch and verify the manifest, say whether an update exists
sudo wcws-updater apply            # install it (add --yes to skip the question)
sudo wcws-updater status           # installed version, last result, rollback available?
sudo wcws-updater rollback         # return to the configuration saved by the last upgrade
sudo wcws-updater auto on          # opt in to daily unattended updates (use "off" to stop)
sudo wcws-updater selftest         # check the signature tooling works on this server
```

Unattended mode is off unless you turn it on. It installs only minor and patch releases of your channel.

To install an update by hand from a package you downloaded and checked yourself, extract it and run `sudo ./upgrade.sh` in the new release folder. It verifies the files, backs up the database, saves your current configuration under `/opt/wcws-control/rollback/`, loads the new images, restarts, waits until the service is healthy and prints the rollback commands.

Logs: `journalctl -u wcws-updater`. The automatic daily run shows up under `systemctl list-timers wcws-updater-auto`.

## Update the agents

Once {{app}} runs the new version, the servers follow by themselves: one at a time, and a busy server waits until its work has finished. The agent downloads the signed files from {{app}} over its encrypted channel, verifies them against its own pinned key, refuses older versions, swaps its files and restarts. If the new agent does not connect within two minutes, the old files are put back, the other servers keep their agent, and the notification **Agent update failed** is sent. Owners can also press **Update agent** on a server page, and can turn the automatic update off with **Update servers automatically** on the **Updates** tab. Details are in [Add and manage a Docker server](docker-servers.md#update-the-agent).

## Rolling back

- A failed update leaves the old version running, or rolls back by itself, and the **Progress** block says which.
- To go back later: `sudo wcws-updater rollback`.
- Going to an older release on purpose is only possible on the host, with `--allow-downgrade`, a version and an older manifest address. It is deliberate friction.
- Database migrations only move forward. If the new version changed the database in a way the old version does not understand, the old version refuses to start with the message "database schema is newer than this build". In that case restore the pre-upgrade database dump from `/opt/wcws-control/backups`. See [Back up and restore the control plane](platform-backups.md).

## What you should see

- The **Updates** tab shows the new version number and **Up to date** afterwards.
- **History** has a new entry with the result.
- Your servers are still **Online**. A few minutes later each one shows the new agent version.

## Common problems

- **"No release key".** Your build contains no public key. Every update is refused until you build with one.
- **"Not configured".** Enter the manifest URL under **Source**.
- **"Only owners can install updates".** Ask an owner, or use the command line as root.
- **"The host updater is not installed".** Run `./install.sh` as root from a newer release, or use `upgrade.sh`.
- **The update was refused with a signature, fingerprint or downgrade message.** These are meant to be refusals. Check that you point at the right release address and that the publisher uploaded all files. Never edit the pinned key on a server to get past it.
- **The new version did not become healthy and the old one came back.** Read `journalctl -u wcws-updater -n 100` and `docker compose logs --tail 100 control-plane` in `/opt/wcws-control`.
- **A server shows Agent update failed.** The new agent did not connect, so the server put the old one back after two minutes. On that server, read `journalctl -u wcws-agent-swap` and `/var/lib/wcws-agent/updates/result.json`. Then press **Update agent** on the server page. The other servers continue once this one is on the new agent.
- **A server stays on Agent update available.** Something is running on it, or it is offline. It is updated when it is free.
