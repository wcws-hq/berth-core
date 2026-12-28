---

title: A tour of the app
summary: Learn where everything is in the dashboard, so you always know where to click.
order: 70
tags: [dashboard, navigation, basics]
audience: beginner
---

This is a walk around the {{app}} dashboard. You do not have to remember it. Come back whenever you wonder "where was that?".

## The layout

The screen has three areas:

- **The left menu** (the sidebar) lists the pages, in groups. **Settings** sits at the bottom.
- **The top bar** has the organization switcher on the left, a **Search** box in the middle and your account badge on the right.
- **The main area** shows the page you picked.

At the bottom of the left menu there is a button to collapse the menu to icons only. The keyboard shortcut is Cmd+B on a Mac and Ctrl+B on Windows and Linux.

## The top bar

- **Switch organization**: the name of your organization. Click it to switch to another one or to accept an invitation.
- **Search**: opens the command palette. You can also press Cmd+K (Mac) or Ctrl+K (Windows and Linux) from anywhere. Type the name of a page or an action and press Enter to jump there.
- **Account badge** (your initials): opens a menu with **Profile and security**, **Settings** and **Sign out**.

## The left menu

### Build

Where you create and run things.

- **Overview**: a summary with the number of **Servers online**, **Services running**, **Deployments, 24h** and **Average CPU**, plus **Resources** charts and **Recent deployments**. The **Quick actions** box has shortcuts: **New app or database**, **New project**, **Add a server**, **Browse templates**, **Review deployments** and **Invite a teammate**.
- **Projects**: your projects, and inside them environments, apps and databases. This is where you will spend most of your time. A project page has an **Environment** switch (for example `production` and `staging`), then two lists: **Apps** and **Databases**, each with a count and its own **New** button. An app row shows its source, its status and its live address as a link that opens in a new tab. A database row says it is private, so only apps in the project can reach it. The **Restricted** label is the safest security setting; hover it for a one line explanation. **Manage environment** and **Manage project** hold the edit, clone and delete actions. On a wide screen a **Layout** switch above the lists changes the table to a grid of cards with the same information, and {{app}} remembers your choice in this browser. On a narrow screen the rows are always cards, one to a row.
- **Secrets**: passwords, tokens and keys. Services receive them as environment variables.
- **Deployments**: every deployment across all services, with status and logs. You can roll back from here.
- **Templates**: one-click installs for popular software and databases.

### Infrastructure

Where your things run.

- **Servers and Clusters**: the machines that run your apps. Add them here with **Add server**.
- **Databases**: managed databases (Postgres, MySQL, MariaDB, MongoDB, Redis).
- **Backups**: schedules, destinations and restores for databases and volumes (the folders that keep an app's files between restarts).
- **Docker**: containers, images, volumes and networks on your Docker servers, with disk usage and cleanup.
- **Schedules**: commands that run inside a service on a timer, like a nightly cleanup.

### Observe

Where you check on things.

- **Monitoring**: CPU, memory, disk and network for your servers.
- **Uptime**: checks that visit your sites and ports and raise an incident when they fail.
- **Requests**: the web traffic that reached your apps, with status codes and speed.
- **Logs**: pick any app or database from a searchable list, grouped by project and environment, and read its live output. Build output is on the deployment.
- **Audit**: a tamper-evident record of who did what (sign-ins, deploys, secret reveals, role changes).
- **Platform logs**: what {{app}} itself is doing. Useful when something is wrong with the platform.

### Settings

At the bottom of the left menu. Settings has its own list of sections next to the page content, and you only see the ones your role allows:

- **Organization**, **Members**, **Roles** and **Policy**: your team and the rules.
- **Single sign-on**: let people sign in with your company login.
- **API keys**: let scripts talk to {{app}}.
- **Registries**: logins for private image libraries.
- **Certificates**: your own HTTPS certificates.
- **DNS providers**: logins so {{app}} can prove domain ownership through your DNS provider.
- **Git providers**: connect GitHub, GitLab, Gitea or Bitbucket.
- **Uploads**: files you uploaded for zip deployments.
- **Notifications**: where alerts are sent.
- **Branding**: the product name, logo and colors.
- **Web server**: facts about this installation, a checklist for HTTPS and platform backups.
- **Updates**: the installed version and an **Update now** button.
- **Account security**: your password, two-factor and passkeys.

## Inside a service

When you open a service (for example from **Projects**), you get a row of tabs:

**Overview**, **Configuration**, **Environment**, **Domains**, **Revisions**, **Deployments**, **Logs**, **Metrics**, **Requests**, **Uptime**, **Terminal**, **Schedules** and **Backups**.

At the top of the service page there are action buttons such as **Deploy** (it says **Redeploy** once the service has been deployed), **Restart** and **Stop**.

In **Configuration**, changes are not applied the moment you type. A bar appears with **Discard** and **Review and save**. Saving creates a new revision. To make it live, press **Deploy** or **Redeploy**.

## What you should see

- A left menu with Build, Infrastructure and Observe groups, and **Settings** at the bottom.
- Search opens when you press Cmd+K or Ctrl+K.

## Common problems

- **I do not see a menu item or a settings tab.** Your role may not allow it. Ask an owner or admin. See [Users, roles and SSO](../operate/users-roles-and-sso.md).
- **The left menu only shows icons.** It is collapsed. Press Cmd+B or Ctrl+B, or use the button at the bottom of the menu.

## What to read next

[Connect your first server](connect-your-first-server.md).
