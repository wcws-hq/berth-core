---

title: Safe canary deploys
summary: Release a new version to a small share of visitors first, and let {{app}} promote it or roll it back based on real errors and speed.
order: 170
tags: [canary, release, traffic, rollback]
audience: intermediate
---

A canary release is a cautious way to ship. Instead of switching everyone to the new version at once, you send a few percent of the traffic to it, watch how it behaves, then raise the share step by step. If the new version starts returning errors or gets slow, the release is pulled back automatically before most visitors notice. The name comes from the canary bird that miners once carried to detect bad air.

{{app}} offers two kinds:

- **A plain canary**: a share of traffic goes to the new version for the health gate time, then it is promoted if it stays healthy.
- **A canary judged by live traffic**: traffic rises in steps, and each step is judged on error rate and latency measured at the proxy. This guide focuses on it.

## What you need

- A service that is already deployed and receiving real traffic.
- At least one public domain on the service. The judging uses the requests that pass through the proxy. See [Domains and HTTPS](./domains-and-https.md).
- At least one replica.
- A health check, so an unhealthy canary is noticed. See [Health checks](./health-checks.md).
- No volumes and no published ports on the service. Two versions would share the volume or fight over the host port, and {{app}} refuses the canary in both cases. See [Volumes](./volumes.md) and [Ports and networking](./ports-and-networking.md).

## Turn it on

1. Open the service and click **Configuration**.
2. In the index, under **Runtime**, click **Strategy**.
3. Choose **Canary**.
4. Set **Canary traffic (%)** and **Health gate (s)** for the plain version, or continue to the next step for the traffic-judged version.
5. Turn on **Judge the canary by live traffic** and fill in the fields:

   | Field                                  | Default                    | Meaning                                                                                                                         |
   | -------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
   | **Traffic steps (%)**                  | `5, 25, 50`                | Share of requests the canary gets at each step. Each step must be higher than the one before. Up to 8 steps, each from 1 to 99. |
   | **Observe each step (s)**              | 120                        | How long each step is watched before it is judged. At least 30, at most 3600.                                                   |
   | **Requests per step**                  | 30                         | How many canary requests a step needs before its numbers mean anything.                                                         |
   | **Max error rate (%)**                 | 2                          | The highest share of 5xx responses of the canary. Responses in the 400s never count.                                            |
   | **Max p95 latency (ms)**               | off                        | Optional. A ceiling for the canary's p95, which is the time within which 95 out of 100 requests finish.                         |
   | **Max p95 regression (%)**             | off                        | Optional. How much slower than the current stable version the canary may be, measured over the same time window.                |
   | **When a step has too little traffic** | **Extend, then roll back** | See below.                                                                                                                      |
   | **Require a healthy canary**           | on                         | Also roll back if the canary's copies stop being healthy while they are watched.                                                |

6. Click **Review and save**, **Save revision**, and then **Redeploy** to start the canary.

For **When a step has too little traffic**, the choices are:

- **Extend, then roll back**: watch longer, up to three times. If there is still too little traffic, roll back.
- **Promote**: a canary that cannot be judged is promoted, unless its few requests already fail.
- **Roll back**: no traffic means no proof, so go back to the stable version.

## What happens during the release

1. The new version starts next to the old one and must pass its health check. It receives 0 percent of the traffic at first.
2. {{app}} sets the first step, for example 5 percent, and watches for the observe time. It ignores the first 10 seconds after each change, and the newest 5 seconds of data, so the numbers are settled.
3. It compares the canary with the stable version. If the error rate or latency limits are broken, with at least **Requests per step** canary requests as proof, the canary is rolled back immediately.
4. If the step passes, the next step starts. After the last step, the canary is promoted: all traffic moves to it and the old version is drained and removed.

With the defaults, three steps of 120 seconds take at least six minutes.

On Docker servers the canary runs as a full set of replicas, so you briefly use up to double the CPU and memory. On Kubernetes, a canary Deployment sized for the largest step is created.

## Watch it and decide by hand

1. Open the service, click **Deployments**, and open the running deployment.
2. The **Canary rollout** panel shows the current step ("Step 2 of 3: the canary has 25% of the traffic"), a countdown to the next decision, and bars comparing **Error rate (5xx)** and **Latency (p95)** for canary and stable.
3. To skip ahead, click **Promote now** to move all traffic to the new version. To abort, click **Roll back**. Both ask for confirmation. You need permission to roll back or to deploy.

The decision is picked up at the next look of the control loop, so it may take a few seconds.

## What you should see

- The deployment panel moves through its steps and ends with an outcome. A good release ends as **Succeeded**. A pulled-back one ends as **Rolled back**, and the log lists every reason with its numbers.
- {{app}} can announce `canary.step`, `canary.promoted` and `canary.aborted` events through [Notifications](../operate/notifications.md).

## Things to know

- While a canary is in progress, other deployments of that service wait in the queue.
- Cancelling the deployment rolls the canary back and ends it as **Cancelled**.
- If the {{app}} server restarts, an undecided canary resumes where it was. If the node does not come back within five minutes, the deployment ends as **Failed** and the canary stays at its last weight until the next deploy.
- Request logs keep the path only, never query strings or headers.
- The error rate counts only 5xx answers. A new version that returns 404s or wrong content will not be caught. Keep a good health check, and watch the **Requests** tab of the service during the release.

## Common problems

- **"A traffic policy judges real requests through the edge proxy. Add a public domain, or use the plain canary."** The service has no domain.
- **"A canary runs two revisions at once and they would share the volumes."** Remove the volumes, or use another strategy.
- **The canary never advances.** The service is not getting enough traffic to reach **Requests per step**. Lower the number, or let the step extend.
- **The canary is rolled back at once.** Open the deployment log for the exact numbers. Raise the limits only if you are sure the new version is fine.
