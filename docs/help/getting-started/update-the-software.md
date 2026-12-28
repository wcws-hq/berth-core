---

title: Update the software
summary: Install a new version of {{app}} from the Settings page or from the command line, then update your agents.
order: 110
tags: [update, upgrade, release, agent]
audience: beginner
---

New versions of {{app}} add features and fix problems. Updates are signed files. Before it installs anything, {{app}} checks the signature and the file checksums against a key built into your installation, so a tampered file is refused.

Plan to update the control server first and then the agents on your app servers.

## What you need

- An **owner** account. Only owners can install updates. Other admins can see the page and check for updates.
- A recent database backup. The update takes one itself, but a copy kept elsewhere is better. See [Platform backups](../operate/platform-backups.md).
- A few minutes. The dashboard is unavailable for a short time while the new version starts.

## Update from the dashboard

1. Open **Settings**, then the **Updates** section.
2. Under **Status** you see the installed version (for example `v0.1.0`) and a label that says whether a newer release is available.
3. Click **Check now** to look for a newer release right away. {{app}} also checks every few hours on its own while **Check automatically** is on. When a newer release is found, a bar appears at the top of every page for the people who may install it. Dismiss it to hide it until the next version.
4. When a newer release is found, a block named **Release 0.2.0** shows its release notes and any **Migration notes** (changes to the database that run automatically).
5. Click **Update now**, read the message, then click **Update now** again to confirm. The message "Update requested" appears.
6. A **Progress** block shows each stage. The page may lose its connection for a moment when the app restarts. Wait and reload.

Behind the scenes, a helper on the server downloads the release, verifies it, takes a database backup, loads the new images, starts the new version and waits until it is healthy. If the new version does not become healthy, it puts the old version back on its own.

### Choose a channel and an update address

Under **Source** you can set:

- **Manifest URL**: the https address of the release file (named `release.json`) that your installation reads. If the field is locked, the server's settings fix it.
- **Channel**: **stable** or **beta**. Stable gets tested releases. Beta gets them earlier. Stay on stable for anything important.
- **Check automatically**: turns the automatic check (about every six hours) on or off.

### History

The **History** block lists past updates and whether each one worked.

## Update from the command line

Use this when the dashboard is down or when you want to watch it happen. Log in to the control server and run:

```bash
sudo wcws-updater check      # is there a newer release?
sudo wcws-updater apply      # install it (asks before it begins)
sudo wcws-updater status     # what is happening now
```

To turn on automatic updates (a daily check that installs minor and patch releases of your channel, and never jumps a major version), run `sudo wcws-updater auto on`. Turn it off with `sudo wcws-updater auto off`. It is off by default.

## Update by hand from a release file

If your server cannot reach the update address, copy the new release file to the server and run its upgrade script:

```bash
tar xzf berth-control-0.2.0.tar.gz
cd berth-control-0.2.0
sudo ./upgrade.sh
```

The script verifies every file, takes a database backup, saves your current configuration under `/opt/wcws-control/rollback/`, loads the new images, restarts the stack, waits until it is healthy, and prints how to roll back.

## Update the agents

After the control server is updated, each app server moves to the matching agent by itself. Nothing has to be pressed.

- The first server starts about two minutes after the control server is back, and the servers go one at a time. The next one starts only after the last one is back on the new agent.
- A server is left alone while a deployment, a database import or another command runs on it. It gets its turn when that has finished.
- The agent downloads the signed package from the control server, swaps its files and restarts. Your apps keep running. If the new agent does not reconnect within 2 minutes, the old files are put back automatically.
- If a server does not take the update, the other servers keep their agent, the server shows **Agent update failed** with the reason, and the notification **Agent update failed** is sent once.

To update a server yourself, open **Servers and Clusters**, click the server, then click **Update agent** (owners only). The button is there for a server that shows **Agent update available** or **Agent update failed**.

To switch the automatic update off, open **Settings**, then **Updates**, and turn off **Update servers automatically**.

You can also run `install-agent.sh` from a newer agent package on the server. The existing enrollment is kept.

> **Note:** Agents installed before this feature existed, or on servers without OpenSSL 3, `jq` and `tar`, show **Agent cannot self-update**. Use `install-agent.sh` from the new package on those.

The agent on a single server (the one tagged **This server**) is updated the same way. Updating the control plane does not restart it.

## The apps commands

On the server, `sudo berth apps status` shows whether this server also runs your apps. `sudo berth apps enable` switches that on for a control plane that was installed without it, and finishes a half-done setup. `sudo berth apps disable` switches it off again and refuses while apps still run on this server, unless you add `--force`. If you roll back below version 0.6.0, run `sudo berth apps disable` first.

## What you should see

- **Settings**, **Updates** shows the new version number and a label saying you are up to date.
- All your servers show **Online** and your apps are still running. Apps keep running while the control server restarts.
- Under **History**, the latest entry is successful.

## Common problems

- **The Update now button is greyed out.** You are not an owner, no newer release was found, or an update is already running. A short note next to the button gives the reason.
- **"The host updater has not started".** On the server, run `systemctl status wcws-updater.path`. The updater is installed by the installer. If it was skipped, run `./install.sh` again from a new release.
- **Check now fails.** The server cannot reach the update address, or the release was not signed with a key your installation trusts. Read the message, and see [Updates and releases](../operate/updates-and-releases.md).
- **The update rolled back.** The new version did not become healthy and the old one was restored. Read `journalctl -u wcws-updater` on the server, and try again later.
- **I want to go back to an older version.** Database changes only move forward. Going back may need restoring a backup taken before the update. See [Platform backups](../operate/platform-backups.md).

## What to read next

[Uninstall](uninstall.md) if you are removing {{app}}, or [Updates and releases](../operate/updates-and-releases.md) for how releases are published.
