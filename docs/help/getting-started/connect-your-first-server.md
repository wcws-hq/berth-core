---

title: Connect your first server
summary: Install the agent on a Docker server so {{app}} can run your apps there, and see it turn Online.
order: 80
tags: [server, agent, docker, enroll]
audience: beginner
---

If you installed {{app}} with the default answer (**Run your apps on this server too?** yes), you are already done: open **Servers and Clusters**. Your own machine is listed there, tagged **This server**, with a green **Online** status. Skip to [Deploy your first app](deploy-your-first-app.md). If it is missing, run `sudo berth apps enable` on the server.

The rest of this guide adds **another** server, which is optional. Use it when you want apps to run on a different machine than {{app}}. You prepare a second Linux server, ask {{app}} for a one-time join token, and install the **agent** (the small program that takes orders from {{app}}) with it. When it works, the server shows as **Online**.

## What you need

- {{app}} installed and signed in. See [Sign in for the first time](first-login.md).
- A second Linux amd64 server for your apps, with Docker Engine and systemd. If you want to build apps from git source code, also install `git` on it.
- Root access on that server (`sudo`).
- The agent package for the version you installed, named `berth-agent-<version>-linux-amd64.tar.gz`, from your download page. For example `berth-agent-0.1.0-linux-amd64.tar.gz`.
- Ports 80 and 443 open inbound on the extra server, and that server able to reach the control server on port 4443 (outbound).

> **Warning:** Do not run this on the server that already runs {{app}} with apps enabled. That server already has its own agent and shares one proxy for the dashboard and your apps. Two proxies would both want ports 80 and 443.

## Steps

### 1. Ask {{app}} for a join token

1. In the left menu, click **Servers and Clusters**.
2. Click **Add server**. A window called **Add a server or cluster** opens.
3. In **Name**, type a name that tells you which machine it is, for example `edge-frankfurt-1`.
4. Under **Runtime**, leave **Docker** selected. (Kubernetes is covered in [Kubernetes clusters](../operate/kubernetes-clusters.md).)
5. Click **Create join token**.

The next view is titled **Connect edge-frankfurt-1**. It shows a **Join token**, a long code that starts with `wcws_join_v1.`. Copy it with the copy button next to it.

> **Warning:** The token is shown once and it works for one enrollment. It expires after 15 minutes. If you close the window or time runs out, click **Add server** again and make a new one. A token sits in your shell history if you type it into a command, so the steps below keep it out of the command line.

Leave this window open. It changes by itself when the server connects.

### 2. Install the agent on the app server

1. Copy the agent package to the app server from your laptop:

   ```bash
   scp berth-agent-0.1.0-linux-amd64.tar.gz admin@apps.example.com:
   ```

2. Log in to the app server and unpack it:

   ```bash
   ssh admin@apps.example.com
   tar xzf berth-agent-0.1.0-linux-amd64.tar.gz
   cd berth-agent-0.1.0-linux-amd64
   ```

3. Run the installer. When it asks for the join token, paste the token you copied:

   ```bash
   sudo ./install-agent.sh
   ```

   If you want this server to be able to build apps from git source code, add `--enable-build`:

   ```bash
   sudo ./install-agent.sh --enable-build
   ```

   You can also pass the token in the environment so you are not asked:

   ```bash
   sudo WCWS_JOIN_TOKEN='wcws_join_v1....' ./install-agent.sh
   ```

The installer creates a system user called `wcws-agent`, puts the program in `/opt/wcws-agent` along with its own copy of Node.js, enrolls the server using your token, and starts it as a systemd service named `wcws-agent`. Enrolling means the agent and the control server exchange certificates so they trust each other.

> **Note:** The agent can start containers, so it belongs to the `docker` group on that server. Anyone who controls a Docker group member controls the whole machine. Treat the app server as a machine that {{app}} manages, and do not keep unrelated private data on it.

## What you should see

- In the window, the message "Waiting for edge-frankfurt-1 to connect" changes to **edge-frankfurt-1 is online**. It also says the edge proxy is being prepared. Click **Open server** to see the server page.
- In the list under **Servers and Clusters**, the server has a green **Online** status.
- On the server page, a section called **Edge proxy** says it is ready. The edge proxy is the front door that sends visitors to your apps.
- On the app server, `systemctl status wcws-agent` shows `active (running)`.

## If the Edge proxy is not ready

The edge proxy is set up right after the server connects. If it did not work, open the server page and click **Prepare** (or **Try again** under **Edge proxy**). The usual cause is that ports 80 or 443 are already in use on that server.

Set your ACME contact email before you rely on HTTPS for apps. Go to **Settings**, open **Policy**, and enter an address in **ACME contact email** (for example `ops@example.com`), then save. Let's Encrypt uses it for certificate notices. If you set it after connecting the server, open the server page and click **Prepare** so the edge proxy picks it up.

## Common problems

- **It stays on "Waiting for ... to connect".** The agent cannot reach the control server. From the app server run `systemctl status wcws-agent` and `journalctl -u wcws-agent -n 50`. Check that your DNS name for the control server resolves from the app server and that port 4443 is open on the control server.
- **The token was rejected or has expired.** Tokens last 15 minutes and work once. Create a new one with **Add server**.
- **The server is Offline.** Check that the agent is running (`sudo systemctl restart wcws-agent`). Apps that were already running keep running while the agent is down. Only control is lost.
- **Docker is not running.** Start it with `sudo systemctl start docker`, then restart the agent.
- **Port 80 or 443 is in use on the app server.** Another web server is running there. Stop it or use a clean server.

## What to read next

[Deploy your first app](deploy-your-first-app.md). For more on managing servers, see [Docker servers](../operate/docker-servers.md).
