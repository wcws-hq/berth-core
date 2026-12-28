---

title: Uninstall
summary: Remove {{app}} from the control server and the agent from your app servers, and choose what happens to your data and running apps.
order: 120
tags: [uninstall, remove, cleanup]
audience: intermediate
---

This guide removes {{app}}. Work in this order: your apps first, then the agents, then the control server. Each step says what is kept and what is deleted, so you can stop at the point you want.

## What you need

- Root access (`sudo`) on the control server and on every app server.
- A backup if you might want your data back. See [Platform backups](../operate/platform-backups.md).

> **Warning:** Removing the control server's volumes deletes your database and the master key. After that, no stored secret can be recovered, and nothing can be restored from the database. Only do this once you have a verified backup, or you are sure you never need the data again.

## Steps

### 1. Decide what happens to your apps

When an agent is removed, the apps it started **keep running** as ordinary containers. {{app}} only stops managing them. If you want them gone:

1. In the dashboard, open each service and click **Stop**, then delete the service, or delete the whole project from its page. Deleting a project cannot be undone.
2. If a service stores files in a volume you want to keep, make a backup first. See [Volumes](../apps/volumes.md) and [Backups and restore](../apps/backups-and-restore.md).

### 2. Remove each agent

1. In **Servers and Clusters**, click the server, scroll to the **Danger zone** at the bottom of the **Overview** tab and use **Delete** (or **Revoke** first). Type the server name to confirm. **Delete** stays switched off while apps or databases still run on the server, so finish step 1 first. This revokes the server's certificate, so it can no longer connect.
2. Log in to the app server, go to the folder you unpacked the agent package in, and run:

   ```bash
   sudo ./uninstall-agent.sh
   ```

   This stops and removes the `wcws-agent` service and the program files in `/opt/wcws-agent`. It keeps the agent's identity in `/var/lib/wcws-agent`.

3. To remove the identity, the service user and `/etc/wcws-agent` as well, run:

   ```bash
   sudo ./uninstall-agent.sh --purge
   ```

The edge proxy container (`wcws-edge-proxy`) that the agent started is left running, together with its certificate volumes. Remove it yourself if you no longer need it:

```bash
sudo docker rm -f wcws-edge-proxy
```

### 3. Remove the control server

Log in to the control server and run these commands:

```bash
cd /opt/wcws-control
sudo docker compose down
```

This stops and removes the three containers and keeps your data (database, keys and certificates in volumes). The dashboard stops answering. You can start it again later with `sudo docker compose up -d`.

To delete the data as well, add `--volumes`:

```bash
sudo docker compose down --volumes
```

Then remove the update helper that the installer set up (skip this if you used `--no-updater` when installing):

```bash
sudo systemctl disable --now wcws-updater.path wcws-updater-auto.timer
sudo rm -f /etc/systemd/system/wcws-updater.path /etc/systemd/system/wcws-updater.service \
  /etc/systemd/system/wcws-updater-auto.service /etc/systemd/system/wcws-updater-auto.timer \
  /usr/local/bin/wcws-updater
sudo systemctl daemon-reload
```

Finally, delete the install folder and, if you want to free disk space, the old images:

```bash
sudo rm -rf /opt/wcws-control
sudo docker image ls
```

Remove the `wcws/control-plane` image and the Postgres and Traefik images listed there with `sudo docker image rm <image>` when nothing else uses them.

### 4. Clean up DNS and the firewall

- Delete the DNS records you created, such as `control.example.com` and any records for your apps.
- Close ports 80, 443 and 4443 if nothing else needs them.

## What you should see

- `sudo docker compose ps` in `/opt/wcws-control` lists nothing (or the folder is gone).
- `systemctl status wcws-agent` on an app server says the unit could not be found.
- The control server's domain no longer opens the dashboard.

## Common problems

- **The app server still shows as Online in the dashboard.** The agent is still running. Run `uninstall-agent.sh` on it.
- **My apps are still running after I removed the agent.** That is expected. List them with `sudo docker ps` and stop what you do not want with `sudo docker stop <name>`.
- **`docker compose down` says no configuration file.** Run it from `/opt/wcws-control`.
- **I removed the volumes by mistake.** The data is gone. Restore from a backup, as described in [Platform backups](../operate/platform-backups.md).

## What to read next

If you are reinstalling, start again at [Install on a server](install-on-a-server.md).
