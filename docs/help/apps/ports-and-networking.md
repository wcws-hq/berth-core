---

title: Ports and networking
summary: Tell {{app}} which ports your app listens on, keep a service private, or open a port directly for things like game servers.
order: 130
tags: [ports, networking, tcp, udp, internal]
audience: intermediate
---

A port is a numbered door on a computer. A web app listens on a port such as `3000`, a database on `5432`. {{app}} needs to know your app's ports, so it can send web traffic to them and check that they are alive. This guide covers the three ways a service can be reached: through a domain, from other services, and through a published port.

## What you need

- A service. If you have none, see [Deploy from a container image](./deploy-from-an-image.md).
- The port number your app listens on. It is in the app's documentation, or in the `EXPOSE` line of its Dockerfile.

## Declare the ports

1. Open the service, click **Configuration**, and go to **Ports**.
2. Click **Add port**.
3. Enter the **Container port**, for example `3000`, and choose **TCP** or **UDP**. Most apps use TCP.
4. Save a revision and redeploy.

The **Container port** is the port inside the container. A domain or a health check can only point at a port listed here.

> **Tip:** The app must listen on all addresses (`0.0.0.0`), not only on `localhost` or `127.0.0.1`. Otherwise nothing outside the container can reach it.

## Way 1: Through a domain (web traffic)

This is the normal path for websites and APIs. A visitor opens `https://app.example.com`, the edge proxy of the server answers on ports 80 and 443 and passes the request on to your container port. See [Domains and HTTPS](./domains-and-https.md).

## Way 2: From other services (internal)

Other services in the same environment can reach your service by its name, without any domain.

- A database called `storefront-db` listening on `5432` is reached at `storefront-db:5432`, for example `postgresql://shop:secret@storefront-db:5432/shop`.
- To keep a service private, open **Configuration**, then **Placement**, and set **Exposure** to **Internal**. An internal service has no web route, so domains have no effect and nobody outside can reach it. This is how databases are created.
- Public means the service is routed through the edge proxy when it has domains.

Names work between services that run on the same server, or in the same cluster namespace. Services placed on different servers cannot reach each other by name. Put services that talk to each other on one server.

## Way 3: Published ports (direct access)

Some programs are not websites: a game server on `25565`, a mail server, a database you want to reach from your laptop. A published port opens a port of the server itself and forwards it to your container.

> **Warning:** Published ports skip the edge proxy. They get no HTTPS from {{app}}, no basic auth and no redirects. Anyone who can reach the port can talk to your app.

Published ports are off until an organization admin allows them.

### Allow them (admin)

1. Go to **Settings**, then **Policy**, and find the **Published ports** block.
2. Turn on **Allow published ports**.
3. Only if needed: turn on **Allow publishing on all interfaces** (lets a port listen on every network the server is on) and **Allow privileged host ports** (lets a port below 1024 be used).

### Publish a port

1. Open the service, click **Configuration**, and add the container port under **Ports**, for example `25565` with **TCP**.
2. Go to **Published ports**. The port is listed.
3. Turn the switch **Publish** on, and enter a **Host port**, for example `25565`.
4. Choose where it listens. **127.0.0.1 (this node only)** is the default and is only reachable from the server itself. **0.0.0.0 (all interfaces)** is reachable from outside, and needs **Allow publishing on all interfaces**.
5. Save a revision and redeploy. Also open the port in your server's firewall.

Rules:

- A host port can only be used by one service per server. Two services cannot publish the same one.
- These ports are always refused, because the platform itself uses them: 80, 443, 4100, 4443, 5432, 8080, 8088, 8443 and the Docker and Kubernetes control ports.
- On Docker, a service with a published port can run only one replica.
- On Kubernetes, the host port becomes a NodePort, so it must be between 30000 and 32767, and it listens on every node address, so **Allow publishing on all interfaces** must be on.
- A service with a published port cannot sleep when idle, and cannot use the canary strategy.

## What you should see

- A port you declared shows up in the domain's **Port** list and in the health check's port choices.
- For a published port, from another computer: `nc -vz 203.0.113.10 25565` (use your server's IP and port) reports that the connection succeeded.

## Common problems

- **"targets port 3000, which the service does not expose".** Add that port under **Ports**.
- **The app runs but the site shows 502 or "Bad Gateway".** The domain port does not match the port the app listens on, or the app listens only on `localhost`.
- **"Publishing ports on the node is disabled by the organization policy".** An admin must turn on **Allow published ports**.
- **"Host port ... is already published by ...".** Choose another host port.
- **Another service cannot find mine by name.** Check that both are in the same environment, on the same server, and that mine is not stopped.
