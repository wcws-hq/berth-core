---

title: Move, clone and export
summary: Copy a service or an environment, move a service to another server, and export a whole project to import somewhere else.
order: 260
tags: [clone, move, export, import, migration]
audience: intermediate
---

Sooner or later you want a second copy of something: a staging version of production, a service on a bigger server, or a whole project in another {{app}} installation. This guide covers each one and says plainly what is copied and what is not. The short version: settings are copied, data is not.

## What you need

- The service, environment or project you want to copy.
- Permission to create services for cloning and importing, and permission to deploy and update for moving.

## Clone a service

Use this to make a copy of one service, for example to try a change safely.

1. Open the service.
2. Click **Clone** at the top right.
3. In the dialog **Clone** (with the service name), enter a **Name** for the copy, for example `storefront-api-staging`.
4. Pick the **Environment** for the copy.
5. Click **Clone service**.

A message says **Cloned as** and the new name. The copy starts at revision 1 and is not deployed. Open it, review it, and click **Deploy** when you are ready.

What is copied: the settings, including domains.

What is not copied:

- **Secret values.** Secrets belong to one environment. If the target environment lacks a secret the service uses, the dialog warns you. Create the secret there, or tick **Clone even if secrets are missing there** and fix it later. See [Environment variables and secrets](./environment-variables-and-secrets.md).
- **Deployments** and history.
- **Published ports.**
- **Volume data.** The copy gets new, empty volumes.

A domain that would clash with the original gets a `-copy` suffix (then `-copy-2`, and so on), and the result lists what was renamed. Fix the names to what you want afterwards.

Database links are copied as part of the settings. A link names a database of the same environment, so a service with a link can only be cloned into an environment that has a database of that name. Otherwise the clone is refused and says which database is missing. Cloning a whole environment copies its databases too.

## Clone an environment

Use this to create a staging environment from production.

1. Open the project.
2. Find the environment, and click **Clone environment** on its row.
3. Enter the **Name** of the new environment, for example `staging`. Choose the **Project** if you want it in another project.
4. Click **Clone environment**.

The new environment has the same pod security profile and a copy of every service. The dialog notes: "Configuration only. Secret values, deployments and volume data are not copied, and nothing is deployed. Domains already in use get a -copy suffix." Add the secrets the services need in the new environment, then deploy.

## Move a service to another server

Use this to change where a service runs, for example to a server with more memory.

1. Open the service. It must be running, and no deployment may be in progress.
2. Click **Move**.
3. Pick the **Target node**. Servers that are offline or not yet connected cannot be chosen.
4. Read the notices and click **Move service**.

How it works: the new copy is deployed on the target server first. The old one keeps serving until the new one is healthy. Then {{app}} switches over and removes the old one from its server. If the deployment fails, nothing changes.

> **Warning:** Volume data is not migrated. The service starts with empty volumes on the new server. The data stays on the old server and is not deleted.

To keep your data:

1. Before the move, back up the volumes to a destination that both servers can reach, such as S3 storage. See [Backups and restore](./backups-and-restore.md).
2. After the move, stop the service, restore the backup on the service's **Backups** tab, and start it again.

Also remember DNS. If your domain points at the old server's IP address, point it at the new server's IP, and allow a few minutes for the certificate to be issued again.

## Export a project

Use this to keep a copy of how a project is built, or to set it up in another installation.

1. In the left menu, click **Projects** and open the project.
2. Click **Export**.

Your browser downloads a file named after the project, for example `storefront.wcws.json`. It contains the project, its tags, environments, services with their settings, secret names and compose stacks.

It does not contain secret values, tokens, schedules, notification rules, deployments or certificates. Plain environment variables and build arguments that look like credentials are left out, and the file lists them so you know what to re-enter. Servers, Git providers and registries are replaced by labels that you map again on import.

## Import a project

1. On the **Projects** page, click **Import**.
2. In the dialog **Import a project**, choose the exported file or paste its JSON, and click **Continue**. The file may be at most 3 MiB.
3. On the review step, set the **Project name** and the **Slug**. The slug is part of every container name and cannot be changed later.
4. For each server the bundle refers to, choose which server of this installation it should run on.
5. Check the counts: **Environments**, **Services**, **Stacks**, **Tags** and **Secrets to create**. Click **Import project**.

Nothing is deployed, and no secret is created. After the import:

1. Create the listed secrets in each environment, with real values.
2. Re-enter the variables that were left out.
3. Deploy the services.

Retrying an import that was interrupted does not create the project twice.

## What you should see

- After a clone, a new service or environment appears in the project, with no running state yet.
- After a move, the service page shows the new server under **Node**, and the **Deployments** tab shows the deployment that did the move.
- After an export, a `.wcws.json` file is in your downloads folder.

## Common problems

- **Move is disabled.** The tooltip says why: "Start the service before you move it", "A deployment is in progress", or the service has no server yet.
- **The clone is refused because a secret is missing.** Create the secret in the target environment first, or tick **Clone even if secrets are missing there**.
- **The cloned service shows an error about a domain.** Another service already uses that name. Change the domain on the copy.
- **Import says a file is too large or not a project bundle.** Use a file exported from {{app}} and do not edit it by hand.
