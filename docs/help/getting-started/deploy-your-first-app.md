---

title: Deploy your first app
summary: Press New, pick a repository, add a database and a free address, and watch your app go live. No project setup needed first.
order: 90
tags: [deploy, app, database, domain, project]
audience: beginner
---

This guide takes you from nothing to a running app with a database and a web address. You do not need to create a project or understand environments first. {{app}} sets those up for you.

## What you need

- {{app}} installed and signed in.
- One server in **Servers and Clusters** that shows **Online**. See [Connect your first server](connect-your-first-server.md).
- An app to run: a repository on GitHub, or the name of a Docker image such as `nginx:1.27`.

## Steps

### 1. Press New

Open **Projects** and click **New app or database**. (The same button is on the Overview page under **Quick actions**, and on every project page.) A window offers four cards:

- **App from a Git repository**: {{app}} builds and runs your code.
- **App from a Docker image**: runs a ready-made image.
- **Database**: PostgreSQL, MySQL, MariaDB, MongoDB or Redis.
- **Template**: a ready-made setup such as WordPress or Ghost.

Pick **App from a Git repository** for this guide. To use a Docker image instead, pick the second card and skip step 2.

### 2. Pick your repository

You see a searchable list of your repositories. If none are listed, click **Connect GitHub** and follow the steps on GitHub. When GitHub sends you back, press **New** again. You can also paste the address of a public repository at the bottom of the page.

Click the repository you want.

### 3. Check the settings

One page shows everything that matters. Most of it is already filled in.

1. **Where it goes.** The line at the top reads "Deploying to" a project, an environment and a server. With no projects yet, {{app}} creates one called **My project** with a **production** environment when you deploy. You can rename it or pick another project from the list.
2. **Name.** Taken from the repository. Change it if you like.
3. **Branch.** The default branch is chosen. Pick another from the list if you need to.
4. **Build.** {{app}} looks at your repository and says what it found, for example "We found a Dockerfile." Click **Change** only if that is wrong.
5. **Port.** The port your app listens on. It is read from your Dockerfile when possible, otherwise it is 3000.
6. **Environment variables.** Paste your whole `.env` file into the big box, or add one variable at a time. Names that look secret, such as `API_KEY`, `TOKEN`, `SECRET` or `PASSWORD`, get a lock and are stored encrypted. Click the lock to change that for one variable. A locked value is never shown again.
7. **Add a database.** Choose **PostgreSQL**, **MySQL**, **MariaDB**, **MongoDB** or **Redis**. {{app}} creates it in the same project and gives your app its address in one variable, `DATABASE_URL` (`REDIS_URL` for Redis, `MONGODB_URI` for MongoDB). You can rename the variable.
8. **Domain.** The default is a free address with HTTPS, so there is nothing to set up. To use your own domain, choose **My own domain**, type it, and create the DNS record shown on the page.

### 4. Deploy

Click **Deploy**. You land on a progress page with four steps: **Queued**, **Building**, **Starting** and **Live**. The build log streams underneath.

When it is live, click **Open site**. Links to the app page, the logs and the domain settings sit next to it.

If a step fails, the page explains in plain words what went wrong and what to do next, with a **Try again** button.

## What is automatic

- The project and its **production** environment, when you have none.
- The database and its password. The password is stored as a secret. You can reveal it from the database page, and every reveal is written to the audit log.
- The free address and its HTTPS certificate.
- Locking variables whose names look secret.

## Where the other settings are

Resources, health checks, storage, scaling, redirects and security are under **Advanced settings** at the bottom of the page. It opens the full form with everything you entered already filled in. See [Deploy from a Git repository](../apps/deploy-from-git.md).

## If something goes wrong

- **No server is connected.** Add one under **Servers and Clusters**.
- **You cannot deploy.** The page names the permission you are missing. Ask an organization admin to add it to your role.
- **The free address is not offered.** {{app}} only offers it when it knows the public address of your server. Use your own domain, or add one later.

## Next steps

- [Add a domain](add-a-domain.md) to use your own name.
- [Databases](../apps/databases.md) to connect another app or import data.
- [Environment variables and secrets](../apps/environment-variables-and-secrets.md) for more on locked values.
