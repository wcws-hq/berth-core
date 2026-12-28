---

title: Deploy from a Git repository
summary: Build your own app from a Git repository, run it, and redeploy automatically when you push.
order: 30
tags: [deploy, git, build, dockerfile]
audience: beginner
---

If your code lives in a Git repository, {{app}} can fetch it, build it into a container image on one of your servers, and run it. This guide deploys a small Node app that has a Dockerfile (a text file that tells Docker how to build the app), then turns on deploy-on-push.

## What you need

- A repository you can reach over HTTPS, for example `https://github.com/halloran-supply/storefront-api.git`. SSH addresses are not supported.
- A server that is allowed to build. Builds run on a server whose agent was installed with the build option. If none is available, the deployment fails with the message "No online node with the build capability is available". Ask whoever installed your server. See [Docker servers](../operate/docker-servers.md).
- A build registry, only when the app runs on a different server than the one that builds it, or on Kubernetes. On a single Docker server you need none: the image is built on the server and run from there. An admin sets the registry under **Settings**, then **Policy**, in the **Build and scan** block (field **Build registry**). If it needs a login, add a matching entry under **Settings**, then **Registries**. See [Registries](../operate/registries.md).
- For a private repository: a Git provider connection. See [Git providers and webhooks](../operate/git-providers-and-webhooks.md).

> **Warning:** Builds are not sandboxed beyond the container engine. A Dockerfile can run any command during the build. Only build code you trust, and use a separate build server for untrusted repositories.

## An example Dockerfile

This is the file in the root of the example repository. The app listens on port `3000`.

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY --chown=10001:10001 package*.json ./
RUN npm ci --omit=dev
COPY --chown=10001:10001 . .
EXPOSE 3000
CMD ["node", "server.js"]
```

The `--chown=10001:10001` parts matter. {{app}} starts containers as user `10001`, not as root, so the app needs permission to read its own files. Servers also drop extra Linux powers from the container, so the app must listen on a port above 1024, such as `3000`.

## Create the service

1. Open your project and environment. In the **Apps** list, click **New app**, then **Full service form**.
2. On **Source**, enter a **Service name** such as `storefront-api`.
3. Choose **Git repository**.
4. Under **Git provider**, pick your connection. This is optional for a public repository, but a private one needs it, and picking one lets you choose from a list instead of typing.
5. In **Repository URL**, enter `https://github.com/halloran-supply/storefront-api.git`. Or, with a provider selected, click **Browse repositories**, filter the list, and pick the repository. That fills in the URL and its default branch. Generic Git providers cannot list repositories, so type the address for those. You can always edit the URL by hand.
6. In **Branch, tag or commit**, enter `main`. This is the version that gets built. With a provider and a repository URL set, **Browse branches** lists the branches to pick from. Tags and commits are typed by hand.
7. Leave **Root directory** at `.` if the Dockerfile sits at the top of the repository. For a monorepo, enter the folder, for example `services/api`.
8. Under **Build with**, keep **Dockerfile**. Leave **Dockerfile path** as `Dockerfile` (it is relative to the root directory).
9. Click **Next: Placement** and pick your server.
10. On **Ports**, click **Add port** and enter `3000`.
11. On **Domains**, click **Add domain**, enter `api.example.com`, choose port `3000` and keep HTTPS on.
12. On **Environment**, add any variables the app needs. See [Environment variables and secrets](./environment-variables-and-secrets.md).
13. Click **Next** until **Review**, then **Create service**.
14. On the service page, click **Deploy**.

## Other build types

The **Build with** list has three choices:

- **Dockerfile**: you control the build. Optional fields are **Build target** (a stage name in a multi-stage Dockerfile, empty builds the last stage) and **Build arguments** (name and value pairs). Build arguments are not secret and can end up in image layers.
- **Nixpacks (detects the language)**: no Dockerfile needed. {{app}} looks at your code and builds it. The build server downloads the Nixpacks tool from GitHub, so it needs internet access.
- **Static site**: serves a folder of files with a small web server. Set **Publish directory** (for example `dist`). The web server listens on port `8080`, so add port `8080` and point the domain at it.

## What you should see

- The **Deployments** tab shows a new deployment moving through **Building**, optionally **Scanning**, **Deploying** and **Health check**, then **Succeeded**. A **Pushing** step appears only when a build registry is used.
- Open the deployment to read the build log live. The commit that was built is listed on the deployment page.
- `https://api.example.com` answers once DNS points at the server.

## Deploy automatically on push

Without this, you click **Redeploy** whenever you want the latest code.

1. Make sure the service uses a Git provider (step 4 above). Triggers are off for services without one.
2. Open the service, click **Configuration**, and scroll to **Triggers**.
3. Turn on **Deploy on push**. A push to the branch named in **Branch, tag or commit** builds and deploys the new commit.
4. With a GitHub App provider there is nothing more to do, because webhooks are automatic. With a token provider, add a webhook that points at {{app}}. See [Git providers and webhooks](../operate/git-providers-and-webhooks.md). Open **Settings**, then **Git providers**, and use the row action for the provider to reveal the payload URL and secret.

Only pushes to the tracked branch deploy. You can narrow this further with **Watch paths** on the **Source** step: one pattern per line, for example `src/**` and `package.json`. A push only deploys when a changed file matches a pattern. Leave it empty to deploy on every push. Some providers do not report changed files, and then every push deploys.

> **Note:** If you set **Branch, tag or commit** to a fixed tag or commit, pushes to other branches do nothing, and the same version is built every time.

## Common problems

- **"No online node with the build capability is available".** No server is set up to build. See the requirements at the top.
- **The build fails to push.** This only happens when the app runs on a different server than the one that builds it, or on Kubernetes. The build registry is wrong, or it needs credentials that are not saved under **Registries** with the same host.
- **"The image built on this node is no longer here".** The server's image cleanup removed the image of an older revision. Click **Deploy** again to build it fresh.
- **The build log says the Dockerfile cannot be found.** Check **Root directory** and **Dockerfile path**. Both are relative paths and cannot start with `/` or contain `..`.
- **The app runs but nobody can connect.** The domain port must match the port the app listens on, and the app must listen on all addresses (`0.0.0.0`), not only on `localhost`.
- **The app crashes with a permission error.** The files in the image are owned by root. Use `--chown=10001:10001` as shown, or change the **Run as user** setting. See [Resources and security](./resources-and-security.md).
- **Pushes do not deploy.** Check **Deploy on push**, the webhook, and the **Deliveries** tab of the Git provider, which shows what {{app}} did with each delivery.

## The quick way

Open **Projects**, click **New app or database** and choose **App from a Git repository**. You pick a repository from a searchable list, then one page asks for a name, branch, port, environment variables, a database and a domain. {{app}} detects how to build the repository ("We found a Dockerfile.") and reads the port from the Dockerfile when it can. Click **Deploy** and a progress page follows the build and start.

The steps in this guide are still the full form. It is one click away: **Advanced settings** at the bottom of the quick page opens it with everything you entered already filled in. See [Deploy your first app](../getting-started/deploy-your-first-app.md) for the whole walk-through.
