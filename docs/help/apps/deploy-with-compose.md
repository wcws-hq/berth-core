---

title: Deploy with a Compose file
summary: Turn a docker-compose file into a group of services that deploy together and can be redeployed from the same source.
order: 50
tags: [deploy, compose, stack]
audience: intermediate
---

Docker Compose is a common way to describe an app made of several parts, such as a web app and a database, in one file called `docker-compose.yml`. {{app}} can read that file and create one service for each part. The group is called a stack. All services in a stack are deployed together, in the right order.

{{app}} does not run the Compose tool itself. It reads your file, checks it, and creates ordinary services. Anything that would weaken the safety rules of the platform is refused, and options that only the platform may decide are ignored with a warning.

## What you need

- A project and environment, and a connected server.
- A compose file. Paste it in, or keep it in a Git repository.
- For a repository, a connected Git provider so {{app}} can read the file. See [Git providers and webhooks](../operate/git-providers-and-webhooks.md).

## Example file

```yaml
services:
  web:
    image: ghcr.io/halloran-supply/shop-web:3.2.0
    ports:
      - "3000"
    environment:
      DATABASE_URL: ${DATABASE_URL}
    depends_on:
      - db
  db:
    image: postgres:17.12
    environment:
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - dbdata:/var/lib/postgresql/data
volumes:
  dbdata:
```

## Create the stack

1. Open your project and environment. In the **Apps** list, click **New app**, then **Compose stack**.
2. Enter a **Stack name**, for example `Shop`.
3. Choose the **Environment** and the **Server or cluster**. Every service of the stack starts on this server. You can move a service to another server later.
4. Choose how to provide the file:
   - **Paste YAML**: paste the file into the **docker-compose.yml** box. Only published images work here, because there is no repository to build from.
   - **Git repository**: choose the **Git provider**, enter the **Repository URL** (for example `https://github.com/halloran-supply/shop.git`), the **Branch, tag or commit**, and the **Compose file path**. Services with a `build:` section are built from this repository.
5. In **Environment variables**, enter the values the file refers to, one per line, for example:

   ```text
   POSTGRES_PASSWORD=change-me-please
   DATABASE_URL=postgresql://shop:change-me-please@db:5432/shop
   ```

   Values that look like passwords or tokens are stored as encrypted secrets and shown as `********` afterwards.
6. Click **Preview**. Nothing is created yet.

## Read the preview

The preview page counts **Services**, **Secrets**, **Warnings** and **Blocked** items, and lists:

- **Blocked constructs**: things {{app}} refuses, which stop the stack from being created. Examples are privileged mode, host networking, mounting the Docker socket, mounting a folder from the host, extra Linux capabilities, running as root, one-shot services and external volumes. Fix the file and click **Edit source**, then preview again.
- **Warnings**: options that are ignored or changed on purpose, such as `container_name`, `restart`, `networks`, `deploy` limits and host port mappings. {{app}} sets those itself.
- **Services in deployment order**: each service starts after the ones it depends on.
- **Variables**: every `${VAR}` in the file and whether your environment provides it.
- **Environment secrets that will be created**: values that will be encrypted.

## Create it

Click **Create and deploy** to create the services and start them in dependency order. Or click **Create without deploying** to review the services first and deploy later. You need permission to create secrets if the stack makes any.

After creation, add domains to the services that should be public. See [Domains and HTTPS](./domains-and-https.md). A compose file cannot describe domains, redirects or basic auth, so you set those on each service.

## What you should see

- On the project page, the **Stacks** tab lists `Shop` with its number of services.
- Opening the stack shows a table of services with **Origin**, **Desired**, **Latest deployment** and **Node**.
- The services show up on the **Services** tab too and behave like any other service.

## Change the stack later

Open the stack from the **Stacks** tab. You can:

- Edit the source (the file or the Git reference), or the **Variables**, and apply the change. You see a preview of what changes: services added, changed or dropped, and secrets.
- Choose **Remove services that are no longer in the file** to delete services you removed from the file. Without it, those services keep running.
- Choose **Deploy after applying** to roll out right away.
- Click **Redeploy all** to re-read the source and redeploy every service.

A redeploy keeps what a compose file cannot express: the server, replicas, resources, domains, redirects, basic auth and published ports of each service.

## Limits

- The file can be at most 256 KiB, the variables at most 64 KiB, and the stack at most 50 services.
- A `build:` context must stay inside the repository. Absolute paths, `..`, remote contexts and extra contexts are refused, and build arguments that look like credentials are refused.
- `configs`, `secrets` sections, one-shot init containers and unknown keys are not supported.
- Deleting a stack removes every service it created.

## Common problems

- **Stack cannot be created, with a red Blocked list.** Read each entry. It names the service and the construct. Replace it with a supported option, such as a named volume instead of a host folder.
- **A `${VAR}` shows as missing.** Add it to **Environment variables** and preview again.
- **A service starts before its database is ready.** Add `depends_on` in the file, and add a health check on the database. See [Health checks](./health-checks.md).
- **"A service with this name already exists".** Service names come from the file and must be new in the environment. Rename the service in the file.
