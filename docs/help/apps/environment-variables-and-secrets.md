---

title: Environment variables and secrets
summary: Give your app its settings and passwords without putting them in your code.
order: 70
tags: [environment, secrets, configuration]
audience: beginner
---

Most apps need settings that change between your laptop and the real server: which database to talk to, which mode to run in, an API key. These are passed to the app as environment variables, which are named values that the program can read when it starts. {{app}} has two kinds:

- **Environment variables** for ordinary settings such as `LOG_LEVEL=info`. Anyone who can read the service can see them.
- **Secrets** for passwords, tokens and keys. They are encrypted, and the service only holds a reference to the secret, never the value.

## What you need

- A service. See [Deploy from a container image](./deploy-from-an-image.md) if you do not have one yet.
- Permission to update services, and to create secrets if you want to add one.

## Add plain variables

1. Open the service and click the **Environment** tab.
2. Under **Environment variables**, click **Add variable**.
3. Enter the name, for example `LOG_LEVEL`, and the value, for example `info`.
4. Repeat for each setting, for example `NODE_ENV` = `production`.
5. Click **Review and save** in the bar at the bottom, then **Save revision**.
6. Click **Redeploy** so the running app picks up the new values.

Names may contain letters, digits and underscores, must not start with a digit, and can be up to 128 characters. A value can be up to 65,536 characters.

When a variable's name looks like a credential (for example `DB_PASSWORD`, `JWT_SECRET`, `GITHUB_TOKEN`, `STRIPE_API_KEY` or anything ending in `_KEY`), the value is hidden and a **Show** button appears in the field. A note under it suggests binding a secret instead (see below), because a plain variable is part of the service definition and a secret is stored encrypted. Names that are meant for the browser, such as `NEXT_PUBLIC_API_KEY`, are left readable. Hiding the value only protects the screen; it does not turn the variable into a secret.

### Paste a whole .env file

If you already have a `.env` file, click **Paste .env** at the top of the section. Paste lines such as:

```text
NODE_ENV=production
LOG_LEVEL=info
PORT=8080
```

Quotes, `export` prefixes and comments are understood. Everything is imported as plain variables. Move anything sensitive into a secret afterwards.

## Create a secret

Secrets belong to an environment, so every environment (such as production and staging) has its own set.

1. In the left menu, click **Secrets**. Pick the project and the environment. (You can also open the project, pick the environment in the **Environment** switch, then open the **Secrets** tab.)
2. Click **New secret**.
3. Enter a **Name**, for example `storefront-db-url`. Use letters, digits, dots, dashes and underscores, up to 128 characters.
4. Enter the **Value**, for example `postgresql://shop:s3cr3t-pass@db:5432/shop`. Turn on **Multi-line** if the value has several lines, such as a key file.
5. Click **Save secret**.

The value is stored encrypted and is never shown again unless someone with the reveal permission clicks **Reveal secret**. Every reveal is written to the audit log.

## Bind a secret to a variable

1. Open the service and click the **Environment** tab.
2. Scroll to the **Secrets** section and click **Bind a secret**.
3. In the **Variable** column, type the name the app expects, for example `DATABASE_URL`.
4. In the **Secret** column, pick `storefront-db-url`. The list also offers **Create a new secret...** if you have not made it yet.
5. Click **Review and save**, **Save revision**, then **Redeploy**.

The value is decrypted only at deploy time and travels to the server inside a signed command. It never appears in the service settings or in the revision history.

## Link a database

For a database made with {{app}}, you do not need a secret at all. A database link fills a variable with the database's connection when the service is deployed, so nobody copies the password.

1. Open the service and click the **Environment** tab.
2. Scroll to **Linked databases** and click **Add link**.
3. Pick the database. Only the databases of this environment are listed.
4. Keep the suggested variable name, for example `DATABASE_URL`, or type another. Choose which **Value** the variable gets: **Connection URL**, **Host**, **Port**, **Username**, **Password** or **Database name**.
5. Click **Review and save**, **Save revision**, then **Redeploy**.

Like a secret, the value is read only at deploy time and is never stored in the service settings or the revision history. Links apply when the service runs, not while it builds, so a build that needs the database must read it from a build argument. A variable name can be set only once, as a plain variable, a secret or a link. See [Databases](./databases.md).

## Change or remove a secret

- To change a value, go to the secret list and click **Update** on its row. The new value replaces the old one and the old one cannot be recovered. **The change applies on the next deployment**, so redeploy the services that use it.
- To delete a secret, click **Delete** on its row. A secret that a service still uses cannot be deleted until you remove the binding.

## Use a secret while building

Some builds need a token, for example to install packages from a private registry. For a Dockerfile build from Git or a zip, open **Configuration**, **Source**, and under **Build secrets** add a row: the build argument name, for example `NPM_TOKEN`, and the secret that holds its value. The Environment tab shows the same rows. Declare the argument in your Dockerfile with `ARG NPM_TOKEN`.

The value is read from the secret only when the build runs and is sent to the server in the signed build command. It is never stored in the service settings or in a revision, and it is removed from every line of the build log, however short it is. A name cannot be both a plain build argument and a build secret.

There is one limit you must know. Builds on a server use the Docker Engine without BuildKit secret mounts, so build arguments stay in the image history. Anyone who can read the image can read these values. An image built on the same server that runs it is never pushed, so it stays on that server. Images built on one server and run on another are pushed to your build registry, where anyone with access to it can read them. For a token that must not leave the build, use a short-lived one.

## What you should see

After a redeploy, the app sees the variables. You can check plain variables from the **Terminal** tab by running `env`. Do not print secrets in a shared place. See [Logs, metrics and terminal](./logs-metrics-and-terminal.md).

## Good habits

- If a variable name contains `PASSWORD`, `SECRET`, `TOKEN`, `PRIVATE_KEY`, `API_KEY` or `ACCESS_KEY`, {{app}} warns you to use a secret instead of a plain variable.
- Some names are blocked because they could weaken the server: `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DOCKER_HOST` and `DOCKER_TLS_VERIFY`.
- Build arguments for Git and zip builds are not secret and can end up inside the built image. Never put passwords there.
- A service can have up to 256 secret bindings and up to 16 database links.
- Secrets are not copied when you clone a service to another environment, because secrets belong to one environment. See [Move, clone and export](./move-clone-export.md).

## Common problems

- **My change is not visible in the app.** Variables are read when the app starts. Save the revision and click **Redeploy**.
- **The save is refused and mentions a secret.** The bound secret does not exist in this environment. Create it first, or pick another.
- **The Secrets menu is empty or missing.** Secrets live inside environments. Create a project and an environment first. Listing secrets needs the `secret:read` permission.
- **I cannot reveal a value.** Revealing needs the `secret:reveal` permission.
