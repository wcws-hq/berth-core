---

title: Deploy strategies and rollbacks
summary: Choose how a new version replaces the old one, watch a deployment, and go back to an earlier version if something breaks.
order: 160
tags: [deploy, strategy, rollback, deployments]
audience: intermediate
---

Every time you click **Deploy** or **Redeploy**, {{app}} replaces the running copies of your app with new ones. The deploy strategy decides how. This guide explains the four strategies, how to follow a deployment, and how to roll back to an earlier version.

## What you need

- A deployed service. See [Deploy from a container image](./deploy-from-an-image.md).
- A health check is strongly recommended, because strategies use it to decide when the new version is ready. See [Health checks](./health-checks.md).

## Choose a strategy

1. Open the service and click **Configuration**.
2. In the index, under **Runtime**, click **Strategy**.
3. Pick one of these:

   | Strategy              | What happens                                                                        | Downtime      | Best for                                                                                   |
   | --------------------- | ----------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------ |
   | **Rolling** (default) | Start the new copies, wait until they are healthy, then stop the old ones.          | None          | Most web apps and APIs                                                                     |
   | **Recreate**          | Stop the old copies first, then start the new ones.                                 | A short pause | Apps that must never run two copies at once, such as anything writing to one volume        |
   | **Blue-green**        | Bring up a full new set, switch traffic once it is healthy, then drain the old set. | None          | Releases where you want a clean, all-at-once switch                                        |
   | **Canary**            | Send a share of traffic to the new version and promote it after the health gate.    | None          | Testing a release on a few real users. See [Safe canary deploys](./safe-canary-deploys.md) |

4. For Rolling, Blue-green and Canary, set **Health gate (s)**: how long the new version must stay healthy before it is accepted. The default is 60 and the range is 5 to 900. For Canary, also set **Canary traffic (%)**, the share of requests the new version gets (1 to 99, default 10).
5. Keep **Roll back automatically** on. When a new revision fails its health gate, the previous one is kept or restored.
6. Click **Review and save**, **Save revision**, then **Redeploy**.

> **Note:** Rolling, Blue-green and Canary run old and new copies side by side for a while, so they briefly need extra CPU and memory. They also let two versions touch the same volume at once. If your service has volumes, choose **Recreate**. {{app}} sets Recreate for databases and for templates with volumes, and refuses the canary strategy for a service that has volumes.

## Follow a deployment

A deployment moves through stages: **Queued**, **Building** and **Pushing** (only for Git and zip sources), **Scanning** (only if your organization turned on vulnerability scanning), **Deploying**, **Health check**, and finally **Succeeded**. The other endings are **Failed**, **Cancelled** and **Rolled back**.

1. Open the service and click the **Deployments** tab, or click **Deployments** in the left menu to see every service. The menu page can be filtered by status, such as **In progress** or **Failed**.
2. Click a deployment to open it. You see **Triggered by**, **Duration**, **Revision**, **Commit** (for Git sources), **Image**, **Node** and the live **Deployment log**.

Only one deployment per service runs at a time. Others wait in the queue.

To stop a deployment that is still running, open it and click **Cancel deployment**. The pipeline stops at the next safe point, and the previous revision keeps serving. A step already running on the server may still finish there.

## What a rollback is

When something goes wrong after a deploy, you can go back. {{app}} keeps every revision. A rollback makes a new revision that is a copy of the earlier one, saves it as the current settings of the service, and deploys it. The history stays in order and nothing is deleted. Because the copy is now the saved state, a later deploy, deploy hook or push does not undo the rollback.

### Automatic rollback

If **Roll back automatically** is on and the new version does not become healthy, {{app}} keeps or restores the old version. The deployment ends as **Rolled back**, and the log says why.

### Roll back by hand

1. Open the service, click **Deployments**, and open the deployment you want to roll back from.
2. Click **Roll back**.
3. In the dialog **Roll back** (with your service name), pick a revision in **Roll back to**. Only revisions that deployed successfully before are listed, each with its note and when it ran.
4. Click **Roll back** in the dialog. A message says **Rollback queued**.

The new revision has the note **Rolled back to revision N** in the **Revisions** tab. It is deployed with the image the old revision last ran, so a Git service is not built again.

Rolling back to the revision that is already saved and running is refused. If the old revision ran on another server than the one the service runs on now, the rollback is refused too. Move the service back first.

> **Note:** Secrets are read again at deploy time. A rollback restores the old settings, but if you changed a secret since then, the rolled-back version gets the secret's current value.

## Rollback or restore a draft?

- **Roll back** (on a deployment) deploys an earlier revision right now.
- **Restore as draft** (on the **Revisions** tab) only loads an old revision into the editor so you can change and save it. It deploys nothing.

## Deploy from a script with a deploy hook

A deploy hook is a secret web address that deploys a service when something sends it a `POST` request. Use it from a build server, a script or any tool that can run `curl`.

1. Open the service and click the **Deployments** tab.
2. In the **Deploy hook** panel, click **Create deploy hook**. You need the `service:update` permission.
3. Copy the address that appears. It is shown once and cannot be read again. The panel also gives a ready `curl` command.
4. Call it: `curl -X POST "<the address>"`. Add `?noCache=1` to the end to rebuild without the layer cache. The body is ignored.

The call queues a deployment of the last saved revision, with the trigger **webhook**, and answers `202` with the deployment id. A wrong address of any kind answers `404`, so it does not reveal which services exist. Calls are limited per address and per service.

**Regenerate** makes a new address and the old one stops working at once. **Remove** deletes the hook. Both ask you to confirm. Treat the address like a password: anyone who has it can deploy the service. The address is never written to the audit log, only that a hook was made or removed.

## Migrations on deploy with a release command

Some apps must change their database before the new version can serve, for example a Next.js blog with Prisma. A **release command** does that. It runs once for each deployment, in a short-lived container made from the new image, with the same variables, secrets, linked databases and volumes as the service. It runs before the new version gets any traffic, and the version that is serving keeps serving while it runs.

1. Open the service, click **Configuration**, then **Advanced**.
2. In **Release command**, type the command, for example `npx prisma db push` or `npm run migrate`.
3. Optionally set a **Time limit**. The default is 300 seconds and the most is 1800.
4. Save, then deploy.

The output appears in the deployment log, with secret values hidden. If the command exits with anything but `0`, or runs past the time limit, the deployment fails with the exit code and the new version is never started. Fix the cause and deploy again.

Good to know:

- The command is run without a shell. Quote an argument that has spaces, and use `sh -c '...'` when you need `&&`, pipes or variables.
- A redeploy of the same revision runs it again, so write the command to be safe to repeat. A rollback and a restart do not run it, because they put back an image whose release command already ran. Moving a service to another node does not run it either.
- It runs on Docker servers only. A service with a release command is refused on a Kubernetes server.
- Cancelling a deployment while the command runs stops waiting for it, but the command may still finish on the server.
- The image must contain the tool. For Prisma that means the Prisma CLI is installed in the image, not only in development.

## What you should see

After a rollback, a new revision appears in **Revisions** with the note **Rolled back to revision N**, and a new deployment of it appears at the top of the list and ends as **Succeeded**. The **Overview** tab shows the revision that is serving, and the saved settings match it.

## Common problems

- **The Roll back button is missing.** It needs the `deployment:rollback` permission.
- **No revisions to choose from.** Only revisions that deployed successfully are offered.
- **Every release rolls back.** The health check fails for the new version. See [Health checks](./health-checks.md).
- **A deployment seems stuck in Queued.** Another deployment of the same service is still running. Wait for it, or cancel it.
