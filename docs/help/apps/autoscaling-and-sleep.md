---

title: Autoscaling and sleep
summary: Let {{app}} add copies of your app when it is busy, and put quiet apps to sleep so they cost nothing until someone visits.
order: 180
tags: [scaling, autoscaling, sleep, scale-to-zero]
audience: intermediate
---

A replica is one running copy of your app. Normally you pick a fixed number. Scaling lets {{app}} change that number for you:

- **Autoscaling** adds replicas when the app is busy and removes them when it is quiet.
- **Sleep** (also called scale to zero) stops every copy after a quiet spell. The next visitor wakes it up. A sleeping app uses no CPU or memory, so you can host many small apps on one server.

Scaling is off until you turn it on.

## What you need

- A deployed service. See [Deploy from a container image](./deploy-from-an-image.md).
- For sleep: a **Docker** server, and a public domain on the service, because the first request is what wakes it. See [Domains and HTTPS](./domains-and-https.md).
- A health check, so a waking app is not given traffic before it is ready. See [Health checks](./health-checks.md).

## Turn on autoscaling

1. Open the service and click **Configuration**.
2. In the index, under **Runtime**, click **Scaling**.
3. Turn on **Scale this service**.
4. Choose **Automatic** under the scaling mode. (**Fixed** keeps the replica count from **Placement**, and is what you pick when you only want sleep.)
5. Set the bounds:
   - **Minimum replicas**: never fewer than this while awake. Default `1`.
   - **Maximum replicas**: never more than this. Leave empty to use your organization's limit.
6. Set at least one target. The autoscaler adds replicas when a copy is above the target, and removes them when it is well below:
   - **CPU target (%)**: average CPU of a replica, as a share of its CPU limit. For example `70`.
   - **Memory target (%)**: leave empty to ignore memory.
   - **Requests per replica per second**: leave empty to ignore traffic. For example `50`.
7. Optionally adjust the timing:
   - **Scale up cooldown (s)**: wait this long after adding replicas before adding more. Default 60.
   - **Scale down cooldown (s)**: wait this long after any change before removing replicas. Default 300.
   - **Averaging window (s)**: signals are averaged over this long, and every look must agree before a scale down. Default 120.
8. Click **Review and save**, **Save revision**, then **Redeploy**. Scaling changes apply with the next deploy.

The page ends with a one-sentence summary of what you configured.

### How it decides

Every 15 seconds, {{app}} reads each signal from your running copies. It works out how many replicas it would need to bring each signal to the target, and uses the highest answer. Small differences within 10 percent are ignored. It adds at most double the current count in one step and removes at most a quarter. It only counts replicas that are ready, and it only scales down when every reading in the averaging window agrees. A deploy keeps the replica count the autoscaler had reached.

> **Tip:** Make **Replicas** under **Placement** at least `1` and inside your min and max. It is the count a deploy starts with.

> **Warning:** If the service has volumes, several replicas share them. Only scale out an app whose data tolerates several writers.

## Turn on sleep

1. In the same **Scaling** section, turn on **Scale this service**.
2. Turn on **Sleep when idle**.
3. Set **Sleep after (minutes)**. The default is 30, the minimum 5.
4. Set **Wake timeout (s)**. The default is 30. The first visitor waits this long for the app to start. If it is not up by then, they see a page that refreshes itself.
5. If the service has volumes, turn on **This service keeps data in volumes**. This confirms that the app shuts down cleanly and that only one copy writes at a time.
6. With sleep, you may set **Minimum replicas** to `0` in automatic mode. A minimum of 0 is only allowed with sleep.
7. Save a revision and **Redeploy**.

Only real requests count as use. Health checks and common probe paths do not, so an uptime monitor does not keep the app awake.

## What you should see

- On the **Overview** tab, next to Replicas, you see the count, for example `2 ready of 2`, and `between 1 and 5` for automatic mode. An **asleep** badge appears while the app sleeps, with a **Wake now** button to start it by hand.
- A **deploy to apply changes** badge means you saved scaling settings but have not redeployed.
- On the **Metrics** tab, **Scaling activity** lists recent decisions, each with the reason and the numbers, such as why it scaled up.
- Visiting a sleeping app shows a loading moment while it wakes, then the app.

## Limits

- **Sleep works on Docker servers only.** Kubernetes clusters can autoscale, but they cannot go to zero, because nothing would be there to answer a request and wake the app. The Scaling section says so on a cluster.
- Sleep needs a public domain, and refuses services with published ports and databases. A database cannot sleep, because clients hold long connections and nothing could wake it.
- Without a health check, the first request may arrive before the app listens.
- On Linux servers, the machine's firewall must let the edge proxy reach the waker on its port (18099 by default). The waker is a small program on the server that holds the first request while the app starts. It listens only on an internal address and opens no public port. The agent installer adds the rule when `ufw` is active. On a server set up before version 0.4.1, run `sudo ufw allow from 172.16.0.0/12 to any port 18099 proto tcp` and the same for `192.168.0.0/16`. Without it, the first visit to a sleeping app waits 30 seconds and ends in a 504.
- Public domains get visits from scanners all day. {{app}} counts those as traffic, so a public app may never be idle long enough to sleep.
- Manual changes pause the autoscaler for the scale down cooldown.

## Common problems

- **"A service can only sleep when it has a public HTTP domain".** Add a domain first.
- **"A minimum of 0 means the service sleeps when idle."** Turn on sleep, or set the minimum to 1 or more.
- **"Autoscaling needs at least one target".** Fill in CPU, memory or requests per replica.
- **"The minimum cannot be higher than the maximum".** Fix the two numbers.
- **The Sleep switch is disabled.** The selected server is a Kubernetes cluster, or its agent does not support sleep.
- **It scales up too slowly or too eagerly.** Lower the CPU target to react earlier, or adjust the cooldowns.
