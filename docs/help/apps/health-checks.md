---

title: Health checks
summary: Tell {{app}} how to tell that your app is really ready, so a broken release never replaces a working one.
order: 150
tags: [health, rollout, reliability]
audience: intermediate
---

A container can be running without the app inside it being ready. It may still be loading data, or it may have crashed into a stuck state. A health check is a small test that {{app}} repeats until your app passes. Rollouts use it: the old copies of your app stay up until the new ones pass, and a release that never passes can be rolled back automatically.

## What you need

- A service with a port, if you want a web or port check. See [Ports and networking](./ports-and-networking.md).
- A way for the app to prove it is alive. For websites this is usually a `/health` or `/healthz` page that answers quickly with a success status.

## Without a health check

If you set none, the check type is **None (running for 5 seconds counts as healthy)**. The container only has to stay up for five seconds. That is weak: an app can be running and still broken. Add a real check for anything that matters.

## Add a check

1. Open the service and click **Configuration**.
2. In the index, under **Runtime**, click **Health**.
3. Under **Check type**, choose one:
   - **HTTP request**: {{app}} asks your app for a page. Set the **Path**, for example `/healthz`, and the **Port**, for example `3000`. A success answer counts as healthy. An error answer (status 400 and above) or no answer counts as a failure.
   - **TCP connection**: {{app}} only checks that something accepts connections on the **Port**. Good for databases and other non-web programs.
   - **Command inside the container**: {{app}} runs a command in your container. Put one argument per line, for example `pg_isready`, `-U`, `app`. Exit code `0` means healthy.
4. Set the timing, or keep the defaults:

   | Field                | Default | Allowed  | What it means                                        |
   | -------------------- | ------- | -------- | ---------------------------------------------------- |
   | **Interval (s)**     | 10      | 1 to 300 | Seconds between checks                               |
   | **Timeout (s)**      | 3       | 1 to 60  | How long to wait for one answer                      |
   | **Retries**          | 3       | 1 to 20  | Failures in a row before the app counts as unhealthy |
   | **Start period (s)** | 10      | 0 to 600 | Grace time after start, for slow starters            |

5. Click **Review and save**, **Save revision**, then **Redeploy**.

> **Tip:** Make the health page cheap. Check that the app can answer and that its main dependency, such as the database, is reachable. Do not make it run slow queries.

On Docker servers, HTTP and TCP checks are run by a tiny helper container that talks to your app over the network, so your image does not need `curl` or `wget`. A command check runs inside your own container, so the command must exist there.

## How rollouts use it

During a deploy with the default **Rolling** strategy, {{app}} starts the new copies, waits for them to pass the check, and only then stops the old ones. If the new ones never become healthy and **Roll back automatically** is on, the old revision stays or comes back, and the deployment ends as **Rolled back**. See [Deploy strategies and rollbacks](./deploy-strategies-and-rollbacks.md).

Canary releases and sleeping services depend on the check too. Without one, a canary counts as healthy as soon as its container runs, and a service that wakes up may get its first request before the app listens. See [Safe canary deploys](./safe-canary-deploys.md) and [Autoscaling and sleep](./autoscaling-and-sleep.md).

## What you should see

- A successful deploy shows **Health check** as a step on the **Deployments** tab, ending in **Succeeded**.
- The **Overview** tab shows the check under **Health check**, for example the type and path.
- A failing app shows **Degraded** in the header.

## Health checks and uptime checks

A health check runs on the server next to your app, and is used while releasing. An uptime check, on the **Uptime** tab, probes your public address from outside on a timer and raises incidents. They complement each other. See [Uptime and status pages](../operate/uptime-and-status-pages.md).

## Common problems

- **A new release always rolls back.** Open the deployment log. Often the check path is wrong, the port is wrong, or the start period is too short for a slow app. Raise **Start period (s)**.
- **The check passes in a browser but fails in {{app}}.** The page may redirect to a login or to HTTPS. Point the check at a path that answers directly with success.
- **"Command" check fails with "not found".** The command does not exist in the image. Use an HTTP or TCP check instead.
- **A checked page is behind basic auth.** Health checks go straight to the container and do not pass through the proxy, so basic auth does not affect them.
