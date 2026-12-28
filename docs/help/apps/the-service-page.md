---

title: The service page
summary: Learn what each tab on a service does and how saving a change differs from deploying it.
order: 10
tags: [service, configuration, revisions]
audience: beginner
---

A service is one program that {{app}} runs for you, such as a website, an API or a background worker. Every service has its own page. This guide walks through that page so the other guides in this section make sense.

## Open a service

1. In the left menu, click **Projects**.
2. Click the project, for example `storefront`.
3. Pick the environment in the **Environment** switch (for example `production`), then click the app name in the **Apps** list. Databases are listed under **Databases** and open on their own page.

The breadcrumb at the top of the page shows where you are: Projects, then the project, then the environment, then the service.

## The header

Under the service name you see its live state, such as **Running**, **Degraded**, **Failed**, **Stopped** or **Not deployed**. Badges next to it show the revision number, the kind of service and whether it is `public` or `internal`. A public service is reachable through the web address you give it. An internal one can only be reached by other services in the same environment.

Every button stays on screen. One you cannot use is grayed out, and hovering it tells you why: you lack a permission, a deployment is already running, or the service is stopped or not deployed yet.

- **Deploy**: starts the service for the first time. After that it reads **Redeploy** and starts a fresh rollout of the last saved revision.
- **Rebuild**: deploys again and builds the image without the layer cache, so every step runs from scratch. It needs a Git or zip source. An image service has nothing to build, so the button is disabled and says so.
- **Start** and **Stop**: Stop takes the service offline and keeps your settings and volumes. It asks you to confirm. While a service is stopped, **Start** takes its place and runs the last deployed revision again.
- **Reload**: restarts the running containers in place without building anything. Traffic is briefly interrupted.
- **Terminal**: opens the Terminal tab, a shell inside the running container. It needs the `terminal:exec` permission and a running service.
- **Move**: runs the service on another server. See [Move, clone and export](./move-clone-export.md).
- **Clone**: copies the settings into a new service. Nothing is deployed.

## The tabs

| Tab           | What it is for                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Overview      | State, current revision, replicas (copies of your app) and the server it runs on.                                          |
| Configuration | Every setting on one long page, with an index on the left.                                                                 |
| Environment   | Variables and secrets. See [Environment variables and secrets](./environment-variables-and-secrets.md).                    |
| Domains       | Web addresses, redirects and a password prompt. See [Domains and HTTPS](./domains-and-https.md).                           |
| Revisions     | Every saved version of the settings.                                                                                       |
| Deployments   | The history of rollouts, with build output.                                                                                |
| Logs, Metrics | What the app prints and how much CPU and memory it uses. See [Logs, metrics and terminal](./logs-metrics-and-terminal.md). |
| Requests      | Web traffic that reached the service.                                                                                      |
| Uptime        | Checks that probe your addresses on a timer.                                                                               |
| Terminal      | A shell inside the running container.                                                                                      |
| Schedules     | Commands that run on a timer. See [Scheduled jobs](./scheduled-jobs.md).                                                   |
| Backups       | Snapshots of the service volumes. See [Backups and restore](./backups-and-restore.md).                                     |

## Saving is not deploying

This is the idea that trips up most newcomers.

1. Change a setting on the **Configuration**, **Environment** or **Domains** tab.
2. A bar appears at the bottom of the page with **Unsaved changes**. Click **Review and save**.
3. A dialog called **Review and save** lists exactly what changed. You can type a **Revision note**, for example `Raise memory after the checkout spike`.
4. Click **Save revision**.

Saving creates a new revision, which is a frozen copy of all the settings. It does not touch the running app. To make the app use the new settings, click **Deploy** or **Redeploy** at the top.

If you click Deploy while you still have unsaved edits, {{app}} warns you that a deployment uses the last saved revision and offers **Deploy saved revision**.

> **Tip:** Click **Discard** in the bottom bar to throw away edits you have not saved.

### Go back to an older version

Open the **Revisions** tab and click a revision in the list. You can compare it with another revision on the **Changes** sub tab, read the full text on **Spec**, and click **Restore as draft** to load it into the editor. Restoring as a draft does not deploy anything. Save it as a new revision and deploy when you are ready. To roll back a running app to an earlier deployment, see [Deploy strategies and rollbacks](./deploy-strategies-and-rollbacks.md).

## What you should see

After a deploy, the header state moves through steps like **Queued**, **Building** (only for git and upload sources), **Pulling image**, **Starting** and finally **Running**. The **Overview** tab shows `1 ready of 1` under Replicas.

## Common problems

- **The Deploy button is grayed out.** Hover it. Your role may not include permission to deploy, or another deployment of the service is still running. See [Users, roles and SSO](../operate/users-roles-and-sso.md).
- **The fields are grayed out.** You can read this service but not change it. Editing needs the `service:update` permission.
- **My change did not take effect.** You probably saved but did not deploy. Click **Redeploy**.
