---

title: Add and manage a Docker server
summary: Connect a Linux machine that runs Docker to {{app}}, check that it is healthy, and know how to update, rename, revoke or remove it later.
order: 10
tags: [server, docker, agent, install]
audience: intermediate
---

A Docker server is an ordinary Linux machine where your apps run. {{app}} controls it through a small program called the agent. The agent starts on the server, connects out to {{app}} over an encrypted channel, and waits for instructions such as "run this container". The server does not need any open inbound port for {{app}} itself. It only needs to be able to reach your {{app}} address on port 4443.

The machine that runs {{app}} can be a Docker server too: with the default install it is, and it shows up tagged **This server**. This guide is about adding **other** machines. There the same agent works the same way, but it runs its own edge proxy on ports 80 and 443. On the main server the control plane's front door is the only proxy, and the agent uses it; nothing else is needed.

This guide walks you through adding one, step by step.

## What you need

- A Linux machine with an amd64 (x86_64) processor. Arm machines are not supported by the agent package.
- systemd and `setpriv` (part of util-linux). Almost every mainstream distribution has both.
- Docker Engine 24 or newer installed and running. Check with `docker version`.
- Root access (`sudo`).
- The agent package for your version, a file named like `berth-agent-0.1.0-linux-amd64.tar.gz`. It comes from the same place as your {{app}} release. If you installed {{app}} yourself, it is in the `dist-release` folder next to the control plane package.
- `git` on the server, only if you want this server to build images from git repositories.
- Outbound network access from the server to your {{app}} address on port 4443.
- Ports 80 and 443 free on the server. {{app}} starts its own web proxy there to route visitors to your apps.

> **Warning:** Do not run this on the machine that already runs {{app}} with apps enabled (the server tagged **This server**). It has its own agent and shares one proxy between the dashboard and your apps. To switch that off first, use `sudo berth apps disable`. To go the other way and run apps on the {{app}} machine, use `sudo berth apps enable` instead of a join token.

## Step 1: Create the join token

A join token is a one-time password that lets one machine introduce itself to {{app}}. It works once and expires after 15 minutes.

1. Open **Servers and Clusters** in the left menu.
2. Click **Add server**.
3. Type a **Name**, for example `edge-frankfurt-1`. This is the name you will see in lists and when you place a service.
4. Under **Runtime**, choose **Docker**.
5. Click **Create join token**.

The next screen shows the token and the commands. It says "This token is shown once". Only a hash of the token is stored, so it cannot be displayed again. If you close the dialog, create a new token.

> **Tip:** Keep the dialog open while you do the next steps. It watches for the server and switches to a success message by itself.

## Step 2: Install the agent on the server

1. Copy the agent package to the server, for example with `scp`:

   ```bash
   scp berth-agent-0.1.0-linux-amd64.tar.gz admin@node.example.com:
   ```

2. Log in to the server and unpack the package:

   ```bash
   tar xzf berth-agent-0.1.0-linux-amd64.tar.gz
   cd berth-agent-0.1.0-linux-amd64
   ```

3. Run the installer. Put the join token in the environment instead of on the command line, so it does not end up in your shell history:

   ```bash
   sudo WCWS_JOIN_TOKEN='paste-the-token-here' ./install-agent.sh
   ```

   If you leave the token out, the installer asks for it on the terminal.

If you want this server to build images from git repositories, add `--enable-build`:

```bash
sudo WCWS_JOIN_TOKEN='paste-the-token-here' ./install-agent.sh --enable-build
```

### What the installer does

- Checks the package files against their checksums.
- Creates a system user called `wcws-agent`.
- Installs the agent into `/opt/wcws-agent`, together with its own copy of Node.js. You do not need Node.js on the server.
- Enrolls the server with {{app}}. The agent keeps its identity in `/var/lib/wcws-agent`.
- Installs and starts a systemd service called `wcws-agent`.

The dialog in {{app}} also shows `wcws-agent enroll` and `wcws-agent run` commands. Those are for a machine that already has the agent program. On a fresh server the installer is easier because it also creates the user and the service.

> **Note:** Running the installer again from a newer package upgrades the agent and keeps the existing enrollment. You do not need a new token for that.

### About Docker access

The agent user belongs to the `docker` group. On any Linux machine, access to the Docker group is the same as root access. That is how the agent can run containers. Treat this server as one that {{app}} operators fully control, and do not share it with unrelated teams.

## What you should see

- In the dialog, the message changes to the server name followed by "is online", with an **Open server** button.
- In **Servers and Clusters**, the server appears with the status **Online**. Before its first connection the status reads **Waiting for first connection**.
- On the server page, under **Edge proxy**, you read "Edge proxy ready on ports 80 (HTTP) and 443 (HTTPS)". This can take a few seconds after the first connection.

## Check the server from the command line

On the server:

```bash
systemctl status wcws-agent
journalctl -u wcws-agent -n 50
sudo -u wcws-agent /opt/wcws-agent/bin/wcws-agent status --data-dir /var/lib/wcws-agent
```

The last command prints, among other things, how many days are left on the agent certificate.

## What the server page shows

Click the server name to open it. It has three tabs: **Overview**, **Resources** and **Cleanup**.

- **Overview** shows hostname, system, CPUs, memory, Docker version, agent version, when the agent certificate expires, when the server was enrolled, and how many services run on it. Under the server name, a line says when the agent was last seen, for example "Last seen 12s ago". The **Edge proxy** section shows whether preparation worked, and lists capabilities such as Deploy, Build, Image scan, Terminal, Backups and Ingress. At the bottom, the **Danger zone** holds **Revoke** and **Delete**.
- **Resources** lists containers, images, volumes and networks on the machine.
- **Cleanup** frees disk space. See [Free disk space on a server](disk-cleanup.md).

Buttons at the top of the server page:

- **Rename** changes only the display name. Services keep running.
- **Prepare** asks the agent to set up or repair the web proxy. It is only available while the server is online. If preparation failed, a **Try again** button appears in the **Edge proxy** section too.

### The Danger zone

Revoke and Delete are kept at the bottom of the **Overview** tab, away from the everyday buttons, because a server that runs your apps is one click from an outage. The section is quiet until you hover it. A line at the top reminds you: "This server runs your apps. {{app}} needs it to deploy, restart and watch them." Both actions ask you to type the server name before they go ahead.

- **Revoke** disconnects the agent and refuses its certificate from now on. The apps and databases on the machine keep running, but {{app}} can no longer deploy, restart or watch them until you enroll the machine again with a new token. If apps run on the server, the confirmation window says so in a red box.
- **Delete** removes the server record and disconnects the agent. Containers already on the machine are not touched. Delete is switched off while apps or databases still run on the server, and the section says why, for example "2 apps and databases still run on this server. Remove or move them first." {{app}} refuses the request on the server side too, so the API cannot be used to get around it. Move the apps to another server or delete them first.

## Update the agent

After {{app}} itself is updated, each server moves to the matching agent by itself: one server at a time, and never while a deployment, a database import, an open terminal or another command runs on it. The new files are downloaded from {{app}} over the same encrypted channel, checked against the release signature, swapped in, and the service restarts. Your apps keep running. If the new agent does not connect within two minutes, the old files are put back automatically.

While the agent restarts, {{app}} does not start new work on that server. A deployment or a backup started in those seconds is refused with "The agent on this server is restarting for an update. Try again in a minute."

When a server is behind, its page shows **Agent update available** and an **Update agent** button, which only owners can press. The button refuses a busy server and says what is running. A server that did not take the update shows **Agent update failed**; hover over it to read why. The button is still there, and the other servers wait until that server is on the new agent.

Owners can switch the automatic update off under **Settings**, then **Updates**, with **Update servers automatically**.

Servers installed before this feature existed, or without OpenSSL 3, `jq` or `tar`, show that they cannot update themselves. For those, run `install-agent.sh` from a newer package.

Agents never move ahead of {{app}} itself. See [Updates and releases](updates-and-releases.md).

## Agent certificate: renew once a year

The certificate that identifies an agent is valid for 365 days. There is no in-place renewal yet. An agent with an expired certificate cannot connect, although the containers keep running. Put a reminder in your calendar about 11 months after you enroll each server.

To re-enroll before the certificate expires:

1. Create a new join token with **Add server** and the same machine in mind.
2. On the server, stop and move aside the old identity:

   ```bash
   sudo systemctl stop wcws-agent
   sudo mv /var/lib/wcws-agent/agent /var/lib/wcws-agent/agent.old
   ```

3. Run `install-agent.sh` again with the new token.
4. Enrollment creates a new server record. If the name already exists, a short suffix is added. Move your services to the new record, then delete the old one in {{app}}. That also revokes its certificate.

Plan this for a quiet hour. Services keep running during the swap, but they cannot be managed until the new record is online.

## Remove the agent from a server

```bash
sudo ./uninstall-agent.sh
```

Add `--purge` to also remove the node identity and the `wcws-agent` user. Then delete the server in {{app}} so its certificate is revoked. Containers that the agent started keep running until you remove them.

## Common problems

- **The server stays at "Waiting for first connection".** The token may have expired or been used already. Create a new one. Also check that the server can reach your {{app}} address on port 4443, and that the clock on the server is correct.
- **The installer says "the docker group does not exist".** Install Docker Engine first, then run the installer again.
- **The installer says "systemd is required" or "setpriv is required".** Use a distribution with systemd, and install the `util-linux` package.
- **"Enrollment failed".** Tokens are single use and expire after 15 minutes. Create a new one.
- **The edge proxy failed to prepare.** Look at the message under **Edge proxy**. The usual cause is that something else already listens on port 80 or 443. Stop that program, then press **Try again**.
- **The server shows Offline.** See [Troubleshooting](troubleshooting.md#a-server-shows-offline).
- **You want to deploy a first app now.** Continue with [Deploy your first app](../getting-started/deploy-your-first-app.md).
