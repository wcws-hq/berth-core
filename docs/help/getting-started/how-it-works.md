---

title: How it works
summary: Understand how {{app}} runs on one server that does everything, and how you can add more servers later.
order: 20
tags: [overview, architecture]
audience: beginner
---

Before you install, it helps to know what will be running where. This page explains the moving parts with no jargon you cannot look up.

## One server does everything

The simplest setup is a single Linux server. You run one install command on it, and that one machine runs {{app}} and your apps together. This is how most people start, and it is all you need until you outgrow the machine.

On that server there are four parts:

**1. The control plane.** This is the brain. It hosts the website you click around in (the dashboard), stores your settings in a database, and decides what should run where.

**2. The front door.** One proxy (Traefik) listens on ports 80 and 443. It serves the dashboard and it sends visitors who ask for your domains to the right app. It also asks Let's Encrypt for HTTPS certificates and renews them for you.

**3. The agent.** A small program that takes orders from the control plane, such as "start this container" or "send me the logs". On a single server it runs on the same machine, and it joins {{app}} like any other agent, with a one-time token and certificates. The dashboard shows this machine in **Servers and Clusters**, tagged **This server**.

**4. Your apps.** Each app runs as a container on the same server.

Here is the picture:

```text
  You (browser)           Visitors
       |                      |
       |  https (443)         |  https (443)
       v                      v
  +----------------------------------------------+
  |  One server                                  |
  |                                              |
  |  front door (Traefik, ports 80 and 443)      |
  |     |                      |                 |
  |     v                      v                 |
  |  dashboard + API        your apps            |
  |  database                  ^                 |
  |     ^                      |                 |
  |     +---- agent -----------+                 |
  +----------------------------------------------+
```

The installer asks whether to run your apps on this server too. Answer yes for the setup above. Answer no if you want the control plane alone, and run your apps on other servers.

## Adding more servers (optional)

When one machine is not enough, or you want apps in another country, add a server. A second machine runs only an agent, an edge proxy and your apps. You install the agent there with a join token from **Servers and Clusters**, **Add server**. See [Connect your first server](connect-your-first-server.md).

```text
  +-------------------------+          +---------------------------+
  |  Main server            |  port    |  Extra server             |
  |  dashboard + database   |<- 4443 --|  agent                    |
  |  front door + apps      |  (secure)|  edge proxy (80 and 443)  |
  +-------------------------+          |  your apps                |
                                       +---------------------------+
```

You can also keep the main server for {{app}} only and put every app on other servers. That is the two-server setup. It still works exactly as before, and it is what you get when you answer no to the installer question.

## Who connects to whom

Agents always connect **out** to the control plane, on port 4443. The control plane never logs in to your servers. This has two nice effects:

- Your extra servers do not need to open any port for the control plane.
- The control plane holds no passwords or keys that could open your servers.

The connection is protected with mutual TLS. That means both sides prove who they are with certificates before they talk. The agent only runs commands that carry a signature from the control plane, and each signed command is valid for a short time and for one agent only. The agent on your main server is no exception: it has no special trust.

## How an app gets deployed

When you press **Deploy** on a service, this happens:

1. {{app}} saves the exact settings as a numbered **revision**.
2. It sends a signed command to the agent on the chosen server.
3. The agent pulls the container image (or builds one from your code), starts it, and waits for it to be healthy.
4. The front door of that server starts sending visitors who ask for your domain to the new app.
5. If the new version fails its health check, {{app}} can put the old one back automatically.

## The front door

Every Docker server that runs apps has one proxy on ports 80 and 443. It reads the domain name in each request and passes the request to the right app. On a single server this is the same proxy that serves the dashboard, so there is exactly one program listening on those ports. The dashboard's own address always belongs to the dashboard: {{app}} refuses an app that tries to use it as a domain.

Apps cannot reach the database, the control plane's private network or the Docker socket. They only share a private network with the proxy.

## Docker and Kubernetes

{{app}} can run apps on two kinds of targets:

- **Docker servers.** A normal Linux machine with Docker installed. This is the easiest choice and the one these guides use. Your main server is one.
- **Kubernetes clusters.** An existing cluster you already run. Some features are limited there. For example, scale to zero (putting an idle app to sleep) works on Docker servers only.

Start with the single server. You can add a cluster later: see [Kubernetes clusters](../operate/kubernetes-clusters.md).

## What to read next

- [Concepts](concepts.md) explains the words you will see in the dashboard.
- [What you need](requirements.md) lists what to prepare before installing.
