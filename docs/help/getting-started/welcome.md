---

title: Welcome to {{app}}
summary: A one minute tour of what {{app}} does and which guide to open next.
order: 10
tags: [overview, start]
audience: beginner
---

{{app}} is a tool that runs your apps on servers you own. You tell it what to run (for example a website, an API or a database), choose a server, and press a button. It starts the app, gives it a web address, adds the padlock (HTTPS), and keeps an eye on it afterwards.

You do not need to have used a deployment platform before. These guides explain every technical word the first time it shows up.

## What it can do for you

- Run an app from a ready-made container image, from a git repository, or from a zip file you upload.
- Install popular software (databases, blogs, dashboards) from the Templates page with one form.
- Give each app its own web address and a free HTTPS certificate.
- Show logs, charts and a live terminal for every app.
- Roll back to an earlier version when a new one misbehaves.
- Back up your databases and files on a schedule.
- Let your team sign in with different levels of access.

## The 60 second picture

1. You install {{app}} on one Linux server. This is the **control server**. It hosts the website you click around in.
2. You connect one or more servers that will run your apps. A small helper program called an **agent** is installed on each of them.
3. You create a project, add a service (your app), pick a server, and press **Deploy**.
4. You point a domain name at the server and the app is live at `https://app.example.com`.

The first time through takes about an hour, mostly waiting for downloads and certificates.

## Where to go next

If you are brand new, read these in order:

1. [How it works](how-it-works.md): the big picture in plain words.
2. [Concepts](concepts.md): project, environment, service, server and the other words you will see.
3. [What you need](requirements.md): the server, domain name and ports to prepare.
4. [Install on a server](install-on-a-server.md): one command, then a setup link.
5. [Sign in for the first time](first-login.md): create your owner account.
6. [Connect your first server](connect-your-first-server.md) and [Deploy your first app](deploy-your-first-app.md).

When you want more, the other sections go deeper:

- **Getting started** (this section) covers installing, signing in and your first deployment.
- **Apps** covers everything about running an app: [images](../apps/deploy-from-an-image.md), [git](../apps/deploy-from-git.md), [environment variables and secrets](../apps/environment-variables-and-secrets.md), [domains and HTTPS](../apps/domains-and-https.md), [databases](../apps/databases.md) and [backups](../apps/backups-and-restore.md).
- **Operate** covers running the platform itself: [servers](../operate/docker-servers.md), [users and roles](../operate/users-roles-and-sso.md), [notifications](../operate/notifications.md), [the audit log](../operate/audit-log.md), [security](../operate/security-checklist.md) and [troubleshooting](../operate/troubleshooting.md).

If a word is unfamiliar, look it up in the [glossary](glossary.md).

> **Tip:** Keep this Help section open in one browser tab and {{app}} in another. Then you can follow a guide while you click.
