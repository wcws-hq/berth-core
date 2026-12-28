---

title: What you need before you install
summary: Check that you have the servers, domain name, open ports and tools ready, so the install goes through the first time.
order: 40
tags: [install, requirements, dns, firewall]
audience: beginner
---

This page is a checklist. Spend ten minutes here and the install in the next guide will be quick and calm.

By default you need **one server**. It runs {{app}} and your apps together, like a self-hosted platform on a single machine. Extra servers are an optional second step.

## What you need

### 1. One server

- A Linux server on the amd64 (also written x86_64) chip type. Most cloud servers are this type.
- At least 2 CPU cores, 2 GB of memory and 20 GB of disk for {{app}} alone. Add what your apps need on top: a server that also runs apps should have 4 GB of memory or more.
- Docker Engine version 24 or newer, with the Compose v2 plugin. To check, log in to the server and run `docker compose version`. If it prints a version, you are fine.
- Root access, or a user that is in the `docker` group. Root is what the installer command uses (`sudo`).
- The tool `openssl` (it is on almost every server by default).
- A public IP address that the internet can reach.

> **Note:** If Docker or `openssl` is missing, the installer stops with a message before it changes anything.

### 2. A domain name for the control server

Pick a name such as `control.example.com`. This is the address you will type in your browser to open {{app}}, and the address your agents connect to.

You need to be able to create DNS records for it. DNS is the phone book of the internet: a record says "this name lives at this IP address". You manage records at your domain registrar or DNS provider (for example Cloudflare, Namecheap or Route 53).

### 3. An email address

The installer asks for an email address. Let's Encrypt, the free service that issues HTTPS certificates, uses it to warn you if a certificate is about to expire. Use an address someone actually reads.

### 4. Optional: more servers for your apps

You do not need this to start. If you want to run apps on a different machine later, use a separate Linux server with:

- Docker Engine installed.
- systemd (the service manager found on nearly every modern Linux).
- A public IP address if you want to open your apps from the internet.

If you want {{app}} to build apps from git source code, that server also needs `git`.

You can connect it any time, in [Connect your first server](connect-your-first-server.md). If you prefer the control plane alone on its machine, answer no when the installer asks whether to run apps on this server, and add app servers instead.

## Step 1: Create the DNS record

Do this before installing. The certificate cannot be issued until the name points at your server.

1. Log in to your DNS provider.
2. Create an **A record** (a record that maps a name to an IPv4 address):
   - Name: `control` (or `control.example.com`, depending on how your provider asks)
   - Value: the public IP of the control server, for example `203.0.113.10`
3. If the server has an IPv6 address, add an **AAAA record** with that address too.
4. Wait a few minutes, then check from your laptop:

```bash
nslookup control.example.com
```

The answer should show your server's IP address.

For apps, create a second record later. A wildcard record such as `*.apps.example.com` pointing at the app server saves you from adding one record per app. See [Add a domain](add-a-domain.md).

## Step 2: Open the firewall ports

A **port** is a numbered door on a server. A **firewall** decides which doors are open. Open these on your server:

| Port       | Who uses it   | Why                                                                                       |
| ---------- | ------------- | ----------------------------------------------------------------------------------------- |
| 80 (TCP)   | Anyone        | Let's Encrypt checks you own the name here, and web visitors are sent on to HTTPS         |
| 443 (TCP)  | Anyone        | The {{app}} dashboard and your apps over HTTPS                                            |
| 4443 (TCP) | Extra servers | Agents on other servers connect here (a single server does not need it open to the world) |
| 22 (TCP)   | You           | SSH, so you can log in to manage the server                                               |

On each extra server that only runs apps, open:

| Port             | Direction                      | Why                                             |
| ---------------- | ------------------------------ | ----------------------------------------------- |
| 80 and 443 (TCP) | Inbound from anywhere          | Visitors reach your apps through the edge proxy |
| 4443 (TCP)       | Outbound to the control server | The agent connects out to {{app}}               |

Do not open ports 5432 (the database) or 4100 (the internal app port) to anyone. They are never meant to be public.

> **Warning:** Docker changes the firewall rules on its own. Rules you set with `ufw` or `firewalld` may not stop traffic to ports Docker has published. If you need to limit who can reach 4443, set the limit in your cloud provider's firewall (often called a security group), not only on the server.

If a server runs `ufw` and hosts apps, one more rule is needed for scale to zero: the proxy talks to the waker on the server itself, and `ufw` blocks that by default. The installer adds it for you, on a single server and on an extra one. To add it by hand: `sudo ufw allow from 172.16.0.0/12 to any port 18099 proto tcp`, and the same for `192.168.0.0/16`. This opens the port only to Docker's private networks.

## What you should see

Before moving on, confirm all of these:

- `docker compose version` works on the control server.
- `nslookup control.example.com` shows the control server's IP address.
- Your cloud firewall allows inbound 80, 443 and 4443 to the control server.
- You know which email address you will use for certificate notices.

## Common problems

- **The name does not resolve yet.** DNS changes can take from a few minutes to an hour. Wait and check again before you install.
- **Docker is not installed.** Follow the instructions on the Docker website for your Linux version, then run `docker compose version` again.
- **My server is ARM (for example a Raspberry Pi or an ARM cloud server).** The release packages are built for amd64 only. Use an amd64 server.
- **Port 80 is already in use.** Another web server on the same machine is using it. Stop that web server or use a clean server.

## What to read next

[Install on a server](install-on-a-server.md).
