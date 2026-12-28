---

title: Install on a server
summary: Install {{app}} on a Linux server with one command, or by hand from the release file, and finish with a one-time setup link.
order: 50
tags: [install, server, https]
audience: beginner
---

This guide installs {{app}} on your server. By default the same server also runs your apps, so one command gives you a working platform. There are two ways: run one command from your download page (recommended), or unpack the release file and run the installer yourself. Both end with a setup link that you open in your browser.

## What you need

- A Linux amd64 server with Docker installed, as described in [What you need before you install](requirements.md).
- A domain name such as `control.example.com` that already points at the server's IP address.
- Ports 80, 443 and 4443 open to the internet.
- An email address for Let's Encrypt certificate notices.
- A way to log in to the server: SSH from your laptop. If you have never used SSH, your cloud provider usually has a "Console" or "Connect" button that opens a terminal in your browser.

## What the installer sets up

The installer puts these programs on the server. Each one runs as a container (a sealed box that holds one program and everything it needs):

1. **The app**: the {{app}} dashboard, its API and the gateway that agents connect to.
2. **Its database**: a PostgreSQL database that stores your projects, users and settings.
3. **An HTTPS front door**: a proxy (Traefik) that listens on ports 80 and 443 and gets a free Let's Encrypt certificate for your domain. It also serves your apps when they run on this server.

The database is not reachable from the internet. Only the front door (80 and 443) and the agent gateway (4443) are.

## Should this server run your apps too?

When you run the installer at a terminal, on a server whose ports 80 and 443 are free, it asks **Run your apps on this server too?** The default is yes. With yes, the installer also installs the **agent** on the same machine, joins it to {{app}} as a server tagged **This server**, and finishes with the message that you can deploy right away. It checks the agent package against the same signed release the installer came from, so nothing unverified is downloaded.

With no, you get the control plane alone, exactly as in earlier versions, and you add servers for your apps later: see [Connect your first server](connect-your-first-server.md).

You can also decide with a flag, which is the only way when there is no terminal:

```bash
curl -fsSL https://berth.wcws.net/install | sudo sh -s -- --with-apps
curl -fsSL https://berth.wcws.net/install | sudo sh -s -- --no-apps
```

Without a terminal and without a flag the installer does not run apps on this server. `--yes` only accepts the plan, so it does not turn apps on either: add `--with-apps` for that. The choice is written to the settings file as `WCWS_SINGLE_SERVER=1`, and a later run of the installer keeps it. To change your mind on an existing install use `sudo berth apps enable` or `sudo berth apps disable`; see [Update the software](update-the-software.md) for the rest of the `berth` commands.

The node of your own server joins the organization that the owner account creates. On a fresh install that account does not exist yet, so at a terminal the installer shows the setup link first and waits for you to create the account, then goes on by itself. Without a terminal it finishes the control plane and tells you to run `sudo berth apps enable` once the account exists. That command is safe to run again.

## Option 1: Run the installer command from your download page

### Steps

1. Log in to the server with SSH, for example:

   ```bash
   ssh admin@control.example.com
   ```

2. Copy the installer command from the download page. It looks like this:

   ```bash
   curl -fsSL https://berth.wcws.net/install | sudo sh
   ```

   `curl` downloads the installer script. The `| sudo sh` part runs it as the administrator.

3. Paste it into the terminal and press Enter.

4. Answer the questions it asks:
   - **The domain name** of this server, for example `control.example.com`. It must already point at this server.
   - **An email address** for HTTPS certificate notices, for example `ops@example.com`.
   - **Run your apps on this server too?** Press Enter for yes, or type `n`.

5. Wait. The installer downloads the program files, checks them, loads the images, starts everything and waits until the app reports that it is healthy. This usually takes a few minutes. Most of the time goes into downloading.

6. Read the message at the end. It prints a **setup link**, which looks like this:

   ```text
   https://control.example.com/setup#token=...
   ```

   Copy the whole link, including everything after the `#`.

### About the setup link

The setup link is how you prove that you, and not a stranger, are the first person to set up the dashboard. It contains a one-time token (a long secret code). It works until the owner account is created. After that, setup is closed for good and the link stops working.

Treat the link like a password until you have used it. Do not paste it in chat or tickets.

### If you lose the setup link

Log in to the server again and run:

```bash
cd /opt/wcws-control
docker compose exec control-plane wcws setup-token
```

It prints a fresh link. This only works while setup is still open.

## Option 2: Install by hand from the release file

Use this if the server cannot run `curl | sh`, or you want to check each step yourself. You need the release file `berth-control-<version>-linux-amd64.tar.gz` and its checksum file `berth-control-<version>-linux-amd64.tar.gz.sha256`, from your download page. The example below uses version 0.2.0.

1. Copy both files to the server from your laptop:

   ```bash
   scp berth-control-0.2.0-linux-amd64.tar.gz berth-control-0.2.0-linux-amd64.tar.gz.sha256 admin@control.example.com:
   ```

2. Log in and check that the file arrived undamaged:

   ```bash
   ssh admin@control.example.com
   sha256sum --check berth-control-0.2.0-linux-amd64.tar.gz.sha256
   ```

   It must print `OK`. A checksum is a short fingerprint of a file. If it does not match, copy the file again.

3. Unpack it:

   ```bash
   tar xzf berth-control-0.2.0-linux-amd64.tar.gz
   cd berth-control-0.2.0
   ```

4. Run the installer with your domain and email:

   ```bash
   sudo ./install.sh --domain control.example.com --email ops@example.com
   ```

   If you leave out `--domain` or `--email`, it asks for them.

The script does these things in order:

1. Checks every file in the package against its checksum list.
2. Copies the program files to `/opt/wcws-control`.
3. Creates the settings file `/opt/wcws-control/.env` that only the administrator can read, and generates the database password.
4. Loads the three container images.
5. Starts the stack and waits until the app is healthy.
6. Installs the small update helper that lets you update from the dashboard later.
7. Prints the setup link.

The installer is safe to run again. It keeps the existing settings and passwords.

## Your server's firewall ports

Make sure these are open on the control server before you open the setup link:

| Port | Why                                                                                   |
| ---- | ------------------------------------------------------------------------------------- |
| 80   | Let's Encrypt proves you own the name here, and plain web visits are sent on to HTTPS |
| 443  | The dashboard                                                                         |
| 4443 | Your app servers (agents) connect here                                                |

## DNS records to create first

Create these before you install:

- An **A record** for `control.example.com` pointing at the server's IPv4 address.
- An **AAAA record** too, if the server has an IPv6 address.

The details are in [What you need before you install](requirements.md).

## What you should see

- The installer ends with a message that says the app is running, followed by the setup link.
- Opening the setup link in your browser shows a page titled **Create the owner account**, with a padlock in the address bar.
- On the server, `cd /opt/wcws-control && docker compose ps` lists three containers (`postgres`, `control-plane` and `traefik`) as running.

## Do this right after installing

The installer prints a reminder: **back up the master key**. The master key is the file that opens every stored secret. If you lose it, all stored secrets (passwords, tokens, keys) are gone for good and cannot be recovered.

```bash
sudo berth backup
```

Copy the result off the server to a safe place. The full routine is in [Platform backups](../operate/platform-backups.md).

## Common problems

- **The setup link shows a certificate warning.** The certificate is requested right after the server starts. Wait a minute and reload. If it still fails, check that your DNS record points at this server and that ports 80 and 443 are open.
- **The page does not load at all.** Check the firewall, then run `cd /opt/wcws-control && docker compose logs --tail 50 traefik`.
- **"not a valid DNS name".** Give the domain without `https://` and without a trailing slash, for example `control.example.com`.
- **The installer says Docker is missing.** Install Docker Engine with the Compose plugin, then run the command again.
- **"checksum mismatch".** The package was damaged or changed. Copy it again from your download page.
- **I typed the wrong domain or email.** Open `/opt/wcws-control/.env` with an editor, fix `WCWS_DOMAIN` or `WCWS_ACME_EMAIL`, then run `docker compose up -d` in that folder.
- **I lost the setup link.** Use the `setup-token` command shown above.

## What to read next

[Sign in for the first time](first-login.md).
