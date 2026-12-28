---

title: Watch server health and web traffic
summary: Read the Monitoring and Requests pages to see CPU, memory, disk, network and visitor traffic, and learn what is and is not recorded.
order: 70
tags: [monitoring, requests, metrics, observe]
audience: beginner
---

Two pages answer two different questions. **Monitoring** asks "is my server healthy?" It shows how busy the machines and containers are. **Requests** asks "what are visitors doing?" It shows how many web requests arrive, how fast they are answered, and how many fail.

Both are under **Observe** in the left menu.

## What you need

- At least one connected server. See [Add and manage a Docker server](docker-servers.md).
- At least one running service for the Requests page to have something to show.

## Monitoring

Open **Monitoring**. At the top you choose which server to look at, or **All servers**, and a time range: 1 hour, 6 hours, 24 hours or 7 days.

The agent on each server reports CPU, memory, disk and network every ten seconds. The page shows four charts:

- **CPU**: how much of the processor is in use.
- **Memory**: how much memory is in use.
- **Disk**: how full the disk is.
- **Network**: data in and out. On Linux Docker servers these numbers come from the machine's network counters. Elsewhere they come from the workloads' own counters.

Below the charts you find two short lists, **Top by CPU** and **Top by memory**, and a table named **Containers, live** with the columns Service, Server, State, CPU, Memory, Network in and out, and Restarts. A service shows up within seconds of starting on a connected server.

In the **Memory** column each service shows what it uses of its own memory limit, for example "498 MiB of 512 MiB". When a service uses 90 percent or more of its limit, the row gets a **near limit** badge and a note appears above the table. The server stops a container that goes over its limit, and {{app}} restarts it, so a service that sits near the limit is one busy moment from a short outage. Raise its memory on the service and redeploy.

On a server's own page, the **Overview** tab has **Memory promised to services**. It adds up the memory limits of every running service on that server and compares the total with the memory the server has. The limits are ceilings, not reservations, so a total above the server's memory is allowed, but then a busy moment can make the server stop a service, a database or {{app}} itself. The note turns yellow when three quarters of the memory is promised and red when more than the server has is promised. A service that sleeps counts as the replicas it wakes to. Builds and the proxy need room as well, so leave some free.

Each chart has a note about threshold lines. A line is drawn when a notification rule watches that resource. When none does, the note reads, for example, "No notification rule watches CPU." To get an alert when a server runs hot, add a rule with the event **Node resource limit crossed**. See [Get alerts in Slack, email and more](notifications.md).

### How to read it

- A flat, high CPU line for hours means the server is under real load. Consider a bigger machine or moving a service.
- Memory that climbs and never falls often means a leak in an app. A **Restarts** count that keeps rising in the container table points to a crash loop.
- Disk that creeps toward full needs attention soon. See [Free disk space on a server](disk-cleanup.md).

For a single service there is also a **Metrics** tab on the service page. See [Logs, metrics and terminal](../apps/logs-metrics-and-terminal.md).

## Requests

Open **Requests**. Pick a server, or all, and a time range. The numbers at the top are **Requests**, **Error rate (5xx)**, **Latency p50**, **Latency p95** and **Sent**.

Two words need explaining:

- A **5xx** response is a status code from 500 to 599. It means the app or the proxy failed to answer properly. The **Error rate (5xx)** is the share of requests that ended that way.
- **Latency** is how long a request took to answer. **p50** is the middle value: half the requests were faster. **p95** means 95 out of 100 requests were faster, so it shows how slow the unlucky ones are. p95 is a better early warning than the average.

Further down you find charts for **Requests per minute**, **Error rate (5xx)**, **Latency percentiles** and **Status classes**, a list of **Busiest services**, and a table of **Recent requests** with Time, Request, Service, Status, Duration, Size and Client. Type in **Path contains** to filter by part of the address.

Each service page also has a **Requests** tab that shows the same view for one service.

### Where the data comes from, and what is kept

On Docker servers, the web proxy that {{app}} starts writes an access log. The agent reads it and sends it to {{app}}. On Kubernetes the agent follows the Traefik pods' log, and the Traefik settings must have the JSON access log turned on.

To protect your visitors, only a small set of facts is kept:

- the time, the proxy router and service name, the host, the method, the path **without the query string**, the status, the duration and the bytes sent;
- the visitor's address, cut down so it can no longer identify a household: the last part is removed (a /24 for IPv4 and a /48 for IPv6).

All request headers and all query parameters are dropped at the source and again by the agent. They never reach {{app}}.

Totals per service and minute are kept for 7 days. The list of recent requests holds at most the newest 20,000 requests of your organization.

> **Note:** The access log only grows without limit while the agent is stopped, because only the agent rotates it. If an agent is down for a long time, check the disk on that server.

## What you should see

- On **Monitoring**, four charts that move, and your containers in the live table.
- On **Requests**, numbers and charts after your service has received some traffic.

## Common problems

- **"No servers to monitor".** Connect a server first.
- **Charts say "No samples in this period yet".** The server is new, offline, or not reporting. Check its status under **Servers and Clusters**.
- **Requests shows "No request logs received yet".** Nothing has gone through the web proxy since logging started, or the proxy has not been prepared with the access log yet. After an upgrade, the first **Prepare** recreates the proxy once, which causes a few seconds without routing. Open the server and press **Prepare** if it has not happened.
- **Requests is empty on Kubernetes.** Enable the JSON access log in the Traefik Helm values. See [Connect a Kubernetes cluster](kubernetes-clusters.md).
- **Numbers look lower than expected.** Only traffic that passes through the proxy {{app}} manages is counted. Traffic to a published port bypasses the proxy and is not recorded.
