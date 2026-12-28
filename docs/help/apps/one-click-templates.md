---

title: One-click templates
summary: Deploy a ready-made app such as Ghost or n8n, with its database and web address, from the template catalog.
order: 60
tags: [templates, deploy, ghost, n8n]
audience: beginner
---

A template is a ready-made recipe for a popular open source app. One click creates every service the app needs (for example the app and its database), sets up storage, generates passwords, picks a web address and starts everything in the right order. This guide deploys Ghost (a publishing platform) and n8n (a workflow automation tool).

## What you need

- A connected server. See [Connect your first server](../getting-started/connect-your-first-server.md).
- A project with an environment.
- Permission to deploy templates, create services and create secrets. If the **Deploy** button on a template is disabled, ask an organization admin.
- A domain name, if you want your own address. Without one, {{app}} generates addresses under the base domain set by your admin (see below).

## Browse the catalog

1. In the left menu, click **Templates**.
2. Use the **Search templates** box. It looks at names, ids, descriptions and tags. Click a tag chip such as **cms** or **automation** to filter, or **All** to clear it.
3. Click a template to open its page.

The catalog ships inside {{app}} and has 47 apps, including Ghost, n8n, Umami, Grafana, Gitea, Vaultwarden, NocoDB, Directus, Keycloak, Mailpit and Paperless-ngx. Some apps from the upstream catalog are not included because they need things {{app}} does not allow, such as mounting the Docker socket or running as root. WordPress, Uptime Kuma and Authentik are examples.

## Look before you deploy

A template page lists:

- **Services**: each container it creates, with its **Image**, **Ports**, **Volumes** and **Starts after** (what it waits for).
- **Domains**: which services get a web address.
- **Variables**: secrets that will be generated for you. The values are never shown on this page.
- **Notes** and **Links** to the project website and documentation.

## Deploy Ghost

1. Open the **Ghost** template. You will see two services: `ghost` and `db` (MySQL). Only `ghost` gets a domain. The database has none, so only services in the same environment can reach it.
2. Click **Deploy**. The **Deploy Ghost** dialog opens.
3. Choose the **Project**, the **Environment** and the **Server or cluster**.
4. Choose your address. You have two options:
   - Leave **Choose hostnames myself** off. Each public service gets a generated hostname under the **Base domain**. Leave **Base domain** empty to use your organization's base domain, or type one such as `apps.example.com`.
   - Turn **Choose hostnames myself** on and type the hostname for each service, for example `blog.example.com`.
5. Optionally enter a **Name prefix**, for example `staging`. It is added in front of the service names, so you can deploy the same template twice into one environment.
6. Click **Deploy**.

The dialog switches to a progress view. Services start in dependency order, so `db` comes first. You can close the dialog and follow progress from the project page (**View project**).

## Deploy n8n

Repeat the same steps with the **n8n** template. It creates one service with a volume named `n8n_data` and a domain that points at port `5678`. If you type `flows.example.com` as the hostname, {{app}} also uses it for the app's own address settings, `N8N_HOST` and `WEBHOOK_URL`.

The template sets the time zone to `Europe/Berlin`. To change it, open the n8n service, click the **Environment** tab, change `GENERIC_TIMEZONE` (for example to `America/New_York`), save a revision and click **Redeploy**.

## What you should see

- The dialog's progress view shows each service moving through **Queued**, **Pulling image** and **Running**, then a headline that the rollout finished.
- On the project page, under **Apps**, you see `ghost` (or `n8n`), and the database under **Databases**.
- If you let {{app}} generate hostnames, the notes on the result list each assigned address. It is a generated name followed by your base domain, for example `apps.example.com`.
- Opening the address in a browser shows the app. For Ghost, the admin screen is at `/ghost` on your address. n8n asks you to create the owner account.

For the address to work, DNS must point at your server first. See [Domains and HTTPS](./domains-and-https.md).

## After deploying

Everything a template creates is an ordinary service. You can open it, change the environment, add a domain, set limits, add backups for its volumes and redeploy. See [The service page](./the-service-page.md) and [Backups and restore](./backups-and-restore.md).

Generated passwords are saved as secrets in the environment, under the project's **Secrets** tab. See [Environment variables and secrets](./environment-variables-and-secrets.md).

Because the app uses volumes, templates use the **Recreate** deploy strategy: the old container stops before the new one starts, so two copies never write to the same data. Expect a short pause during updates. See [Deploy strategies and rollbacks](./deploy-strategies-and-rollbacks.md).

## Common problems

- **The Deploy button is disabled.** You are missing a permission (`template:deploy`, `service:create` or `secret:create`).
- **"No node is online".** Connect a server first, or wait for it to come back online.
- **A hostname is refused.** It must be a valid name and not used by another service. Another service may already answer for that address.
- **Clicking Deploy twice.** Safe. A retry of the same request does not create the services twice.
- **The address does not load.** Check DNS and the certificate. See [Domains and HTTPS](./domains-and-https.md).
- **A generated address uses `localhost`.** No base domain is set. An admin can set one under **Settings**, then **Policy**, in the **Domains and certificates** block (field **Base domain**), or you can choose your own hostnames.
