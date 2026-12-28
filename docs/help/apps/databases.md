---

title: Databases
summary: Create a PostgreSQL, MySQL, MariaDB, MongoDB or Redis database in a few clicks and connect your app to it.
order: 210
tags: [database, postgres, mysql, redis, mongodb]
audience: beginner
---

Most apps need a database to remember things. {{app}} can create one for you as a managed service: it picks a pinned version, generates a strong password, gives it a disk that survives restarts, and keeps it private so only your other services can reach it.

## What you need

- A connected server. See [Connect your first server](../getting-started/connect-your-first-server.md).
- A project with an environment where the database and your app will live.
- Permission to create services and secrets. The credentials are stored as secrets, and the **Create database** button stays disabled without that permission.

## Engines and versions

| Engine     | Default version | Other versions | Port  |
| ---------- | --------------- | -------------- | ----- |
| PostgreSQL | 17              | 18, 16, 15     | 5432  |
| MySQL      | 8.4             | 8.0            | 3306  |
| MariaDB    | 11.8            | 11.4, 10.11    | 3306  |
| MongoDB    | 8.0             | 7.0, 6.0       | 27017 |
| Redis      | 8.2             | 7.4, 7.2       | 6379  |

## Create a database

1. In the left menu, under **Infrastructure**, click **Databases**.
2. Click **New database**.
3. Choose the **Engine**, for example **PostgreSQL**, and the **Version**.
4. In **Name**, enter `storefront-db`. This is the service name, and also the host name other services use to connect.
5. Pick a size:

   | Size   | Disk    | Memory  |
   | ------ | ------- | ------- |
   | Small  | 5 GiB   | 512 MiB |
   | Medium | 20 GiB  | 1 GiB   |
   | Large  | 100 GiB | 4 GiB   |

   MySQL and MongoDB need more room than the other engines, so their **Small** size gets 1 GiB of memory instead of 512 MiB. A larger size is never lowered, and a number you type under **Advanced** is used as it is.

   The memory is a limit for that one container on its server. It is not extra memory: it comes out of the server's own RAM, so the memory limits of everything on a server should add up to less than the server has. If a database goes over its limit the server stops it and {{app}} restarts it, which shows up as a short outage and a restart in the logs. If you see that, raise the memory under **Advanced** and redeploy.

6. Choose the **Project**, **Environment** and **Server or cluster**.
7. Optional: click **Advanced** to set the **Database name** (defaults to the service name), the **User** (defaults to `app`), and a custom **Disk (GiB)** and **Memory (MiB)**.
8. Click **Create database**.

The page for the new database opens, and {{app}} starts it.

## What you should see

- The database page shows its status moving to **Running**.
- The **Overview** tab shows **Volume**, **Memory**, **Created**, **Desired state**, **Last backup** and **Last good backup**.
- A connection panel lists **Engine**, **Host**, **Port**, **User** and **Database**, with a connection string whose password is hidden, for example `postgresql://app:********@storefront-db:5432/storefront_db`.

## Connect an app to the database

The database is reachable by its name from other services in the same environment. Unless you turn on **External access** (see below), it is not published on the server, so nothing outside can connect to it. See [Ports and networking](./ports-and-networking.md).

The easiest way is a database link. You tell the app which variable should hold the connection, and {{app}} fills it in when the app is deployed. You never copy or type the password.

1. Make sure the database is running. A link needs a database that has been deployed at least once.
2. Open your app service and click the **Environment** tab.
3. Scroll to **Linked databases** and click **Add link**.
4. In **Database**, pick `storefront-db`. The list shows only the databases of this environment.
5. In **Variable**, keep the suggested name or type your own. The suggestion is `DATABASE_URL` for PostgreSQL, MySQL and MariaDB, `MONGODB_URI` for MongoDB and `REDIS_URL` for Redis.
6. In **Value**, keep **Connection URL**, or choose **Host**, **Port**, **Username**, **Password** or **Database name** if your app wants the pieces separately.
7. Click **Review and save**, **Save revision**, then **Redeploy**.

What the app receives:

| Value          | Example                                                        |
| -------------- | -------------------------------------------------------------- |
| Connection URL | `postgresql://app:<password>@storefront-db:5432/storefront_db` |
| Host           | `storefront-db`                                                |
| Port           | `5432`                                                         |
| Username       | `app` (Redis logs in as `default`)                             |
| Password       | the generated password                                         |
| Database name  | `storefront_db` (Redis has none, so it gives `0`)              |

A few things to know:

- The connection is read on the server at deploy time and sent to the node in the signed deploy command. It is not stored in the service settings, the revision history, the deployment log or the audit log, and the password is hidden if it ever shows up in a log line. Linking does not need the `secret:reveal` permission. It needs the permission to edit the service.
- If you change the database, for example by recreating it, redeploy the app so it picks up the new connection.
- A link works at run time only. If your build needs the database while it builds, for example to run migrations during a Docker build, a link does not reach the build. Pass what the build needs as a build argument instead, and remember that build arguments are not secret.
- A variable name can be set once: as a plain variable, a secret or a link.
- A database cannot link to another database.
- Because the host is `storefront-db`, the app and the database should run on the same server.

### Connect with a copied secret instead

If you prefer to manage the value yourself, you can still copy it by hand.

1. On the database page, click **Reveal password**. The connection string, password and, for some engines, a root password are shown for 30 seconds. Revealing needs the `secret:reveal` permission and is written to the audit log.
2. Copy the **Connection string**.
3. Create a secret in your environment called `storefront-db-url` with that value. See [Environment variables and secrets](./environment-variables-and-secrets.md).
4. On your app service, open **Environment**, click **Bind a secret**, set the variable to `DATABASE_URL`, and pick `storefront-db-url`.
5. Save the revision and redeploy your app.

## Actions on the database page

The top of the database page has the same buttons as a service page, for the ones that make sense for a database:

- **Deploy** (or **Redeploy**) deploys the saved settings again. The database restarts.
- **Reload** restarts the running container in place.
- **Stop** takes the database offline and keeps its data. **Start** brings it back.
- **Terminal** opens the database terminal.

A button that cannot run now stays on screen, and its tooltip says why, for example while a deployment is in progress.

## Check for image updates

A database runs an official image such as `postgres:17.12` or `mysql:8.4`. The publisher can point a tag at a new image, for example to patch the base system. An update check asks the registry which image the tag points at now and compares it with the one your server runs. It compares digests, which are fingerprints of the image, so a rebuilt tag is detected even when the name is the same.

When there is a difference, the database shows a quiet **Update available** badge in the databases list and next to its name, and the **Overview** tab shows a row with the details. A tag such as `17` or `8.4` follows new releases, so the update may bring a newer version of the same major version. An exact tag such as `17.12` names one release that the publisher rebuilt, so the version stays the same.

- {{app}} checks once a day. An admin can turn this off with **Check for image updates** under **Settings**, then **Policy**.
- Click **Check for updates** to check right now.
- A check never pulls anything. The database keeps running as it is until you click **Update now**.
- **Update now** redeploys the database, which pulls the tag again. The database restarts and is briefly unavailable. It only updates within the same tag and never moves to a new major version. To go from `17` to `18` you create a new database or move the data yourself. Have a recent backup first. See [Backups and restore](./backups-and-restore.md).
- A **Release notes** link appears only for images on `ghcr.io` or Docker Hub that carry a GitHub source label. {{app}} does not fetch anything from GitHub.

The server's agent does the asking, so that server must be able to reach the registry. Private registries use the login saved under **Settings**, then **Registries**. An agent that is too old shows that it cannot check for image updates until you update it. The full description of the check is in [Deploy from a container image](./deploy-from-an-image.md#check-for-image-updates).

## Scan the image for vulnerabilities

The **Overview** tab of a database has a **Security** panel. A scan lists the known issues in the packages inside the database's image, from a public vulnerability database. It does not look at your own data or code, it cannot find unknown problems, and a clean result is not a guarantee.

- Click **Scan now**. The scan runs in the background, can take several minutes, and needs permission to update the service.
- The panel shows the counts per severity, how many have a published fix, when the scan ran and the date of the vulnerability database. The table lists the 200 most severe findings and can be filtered by severity, by **Fixable only** and by a search.
- A critical or high issue with a published fix shows a quiet **Fix available** badge in the databases list and next to the database name. A fix usually comes with a newer image, which you get with **Update now**, see above.
- After a deployment the result is marked as scanned before the last deployment, and the badge goes away until you scan again.
- Nothing leaves your server: the scan runs there, on the image that is already present. The weekly automatic scan is off by default. The first scan downloads the scanner (about 264 MB) and its cache (about 1.7 GB). Older agents show that they are too old to scan images. See [Deploy from a container image](./deploy-from-an-image.md#scan-the-image-for-vulnerabilities) for the full description.

## Look inside the database

Open the **Terminal** tab, or click **Terminal** at the top, and then click **Open terminal**. {{app}} starts the engine's own client inside the database container, already signed in as the database user:

| Engine     | Client      |
| ---------- | ----------- |
| PostgreSQL | `psql`      |
| MySQL      | `mysql`     |
| MariaDB    | `mariadb`   |
| MongoDB    | `mongosh`   |
| Redis      | `redis-cli` |

You do not type a password. The client reads it from the container's own environment, and it never travels through your browser, the audit log or a command line. Opening the terminal needs the `terminal:exec` permission, which owners have by default. Each session is written to the audit log, and it closes after 15 minutes without input.

## Change the password

1. Open the database, and in the **Connection** panel click **Change password**.
2. Read the confirmation. It says that apps linked to this database pick the new value at their next deploy. Until then they keep the old password and cannot connect.
3. Click **Change password**.

{{app}} generates a new password and sets it inside the running database first. Only if the database accepts it, {{app}} stores it as the new secret, and writes the change to the audit log. If the database refuses, the stored password stays as it was.

PostgreSQL keeps running. MySQL, MariaDB, MongoDB and Redis restart briefly, so that the container's environment matches the new password. MySQL and MariaDB change the root password too.

When the change is done, the dialog lists the apps in the same environment that link to this database. Click **Redeploy linked apps** to deploy them all, so they pick up the new value now. You need `service:deploy` for that button. Changing the password needs both `secret:update` and `service:update`.

## Reach the database from outside

By default a database is private. **External access** on the **Overview** tab publishes the database port on the server, so a tool on your laptop can connect.

> **Warning:** an open database port is one of the most common ways servers get breached. Bots try common passwords on database ports all day. Turn it on only if you need it, and close it when you are done.

1. In **External access**, switch on **Allow connections from the internet**.
2. Check the **External port**. {{app}} suggests a free one from the ports it knows are in use on that server. It only sees services that it runs itself, so another program on the server may still use the same port.
3. Click **Open the port**. The database restarts to apply it.

The **Connection** panel then shows an **External connection string** with the server's address and the port, with the password hidden. When {{app}} does not know the public address of the server, it says so, and you use the server's own address.

The switch is off and cannot be turned on when the organization policy forbids it. The line under the switch says why. Published ports, and publishing on all interfaces, must both be allowed. See [Deployment policy](../operate/deployment-policy.md). Closing the port always works. Changing it needs the `service:update` permission.

## How it is set up

- It is a normal service with `Internal` exposure, one replica, 500 millicores of CPU, a health check, and a data volume.
- It uses the **Recreate** strategy, because two copies must never share one data folder. A redeploy therefore stops it briefly.
- It cannot sleep and cannot be a canary. Clients keep long connections, and nothing could wake it.
- Each version is pinned to a specific release, for example `postgres:17.12`.

## Backups

Click the **Backups** tab on the database page to back up now, schedule backups and restore. See [Backups and restore](./backups-and-restore.md).

**Redis** has no scheduled backups from {{app}}. It keeps its data through its own snapshots and append-only file on its volume.

## Move data in from another server

To copy an existing database from another server into a database you created here, use the **Import data** tab. See [Move a database to {{app}}](move-a-database-to-berth.md).

## Delete a database

1. Open the database and click **Delete**.
2. Choose:
   - **Keep the data volume**: the database stops and is removed, but the volume and credentials stay on the server.
   - **Delete the data volume and credentials too**: everything in the database is destroyed and cannot be recovered.
3. Confirm. Every service that connects to it loses it.

## Kubernetes

Databases work on Kubernetes clusters too. For now, prefer a Docker server for databases you back up: on Kubernetes, the database password is passed inside the command arguments of the backup, which can appear in the cluster's API logs.

## Common problems

- **"Create database" is disabled.** You lack permission to create secrets.
- **The status is Failed.** Open the service and read the latest deployment. The usual causes are not enough disk or memory, or the image could not be pulled.
- **My app cannot connect.** Check the host (the database service name), the port, and that both are in the same environment and on the same server. If you linked the database, redeploy the app after any change to the database. If you copied the password by hand, check what you copied.
- **The deploy fails with "Database link to ...".** The message says why. The database may have been removed or renamed, may not have been deployed yet, or may have lost its password secret. Fix the database, or edit the link, and deploy again.
- **"Backups are not available for Redis".** That is expected, see above.
- **Change password says the database did not accept it.** Nothing was changed and the stored password is as it was. Read the message, check that the database is running, and try again.
- **Change password says the password was changed but could not be saved.** The database now has a new password that {{app}} did not store. The message names the secret. Set the database password and the secret to the same value, using the database terminal for the first.
- **The external access switch is off and cannot be turned on.** The line below it gives the reason, usually the policy. See [Deployment policy](../operate/deployment-policy.md).

## The quick way

Press **New** and choose **Database**. Pick an engine, keep the suggested name and version (**Change** shows other versions), choose a size (Small, Medium or Large, each described in plain words) and click **Create database**. The next screen shows the host, port, user and database name. The password stays hidden until you press **Reveal password**, which is written to the audit log. From there, **Connect an app** starts the app flow with this database already chosen, and **Import data** opens the import tab.

When you add a database while deploying an app, {{app}} creates it in the same step and links it to the app through `DATABASE_URL` (`REDIS_URL` for Redis, `MONGODB_URI` for MongoDB).
