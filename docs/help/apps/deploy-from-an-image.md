---

title: Deploy from a container image
summary: Run a ready-made container image from Docker Hub, GitHub or a private registry and give it a web address.
order: 20
tags: [deploy, image, docker]
audience: beginner
---

A container image is a packaged app: the program and everything it needs, in one file that someone has already built. If the app you want is published as an image, this is the fastest way to run it. {{app}} pulls the image onto your server and starts it.

This guide runs a small web server image, then covers private images.

## What you need

- A connected server. See [Connect your first server](../getting-started/connect-your-first-server.md).
- A project with at least one environment (for example `production`). See [Concepts](../getting-started/concepts.md) if these words are new.
- The image name with a version tag. This guide uses `nginxinc/nginx-unprivileged:1.27-alpine`, a public web server image.
- Optional: a domain name such as `site.example.com` that you can point at your server.

## Create the service

1. In the left menu, click **Projects** and open your project.
2. Pick the environment in the **Environment** switch, then in the **Apps** list click **New app** and choose **Full service form**. (The quick way below skips most of these steps.)
3. The **New service** page has a list of steps on the left. Nothing is stored until the last step.
4. On the **Source** step, type a **Service name**, for example `hello-web`. Use lowercase letters, digits and dashes.
5. Leave **Container image** selected. In **Image**, enter `nginxinc/nginx-unprivileged:1.27-alpine`.
6. Click **Next: Placement**. Under **Server or cluster**, pick your server. If you only have one online, it is already chosen. Leave **Replicas** at `1` and **Exposure** at **Public**.
7. Click **Next: Ports**, then **Add port**. Enter `8080` as the **Container port** and keep **TCP**. This is the port the program listens on inside its container.
8. Click through **Published ports** and **Environment** without changes. These steps are optional.
9. On the **Domains** step, click **Add domain**. Type `site.example.com`, choose port `8080` and leave HTTPS on. Skip this step if you only want to test and do not have a domain yet.
10. Click **Next** until the **Review** step. Check the summary, then click **Create service**.

The service now exists, but it is not running. Creating a service does not start it.

## Start it

1. On the new service page, click **Deploy**.
2. Watch the state change from **Queued** to **Pulling image**, **Starting** and **Running**.

If you added a domain, make sure its DNS record points at your server before you expect HTTPS to work. [Domains and HTTPS](./domains-and-https.md) shows how.

## What you should see

- The header says **Running**, and the **Overview** tab shows `1 ready of 1` replicas.
- Opening `https://site.example.com` in a browser shows the welcome page of the web server.
- The **Logs** tab shows what the program printed while it started.

## Use a private image

Images on a private registry need a login.

1. Go to **Settings**, then **Registries**, and click **Add registry**. Enter a **Name** (for example `GitHub container registry`), the **Host** (`ghcr.io`), your **Username** and a **Password or token**. See [Registries](../operate/registries.md).
2. In the service, open **Configuration**, then the **Source** section.
3. Set **Image** to the full name, for example `ghcr.io/halloran-supply/storefront-api:2.14.0`.
4. Under **Registry credentials**, pick the registry you added.
5. Click **Review and save**, then **Save revision**, then **Redeploy**.

## Check for image updates

A tag such as `nginx:1.27` is a name, not a fixed file. The publisher can point it at a different image later, for example to patch the base system. An update check asks the registry which image the tag points at now and compares it with the image your server runs. It compares digests, which are fingerprints of the image, so a rebuilt tag is detected even when the name is the same.

When the registry serves a different image, the service shows a quiet **Update available** badge in the service list and next to its name, and the **Overview** tab shows a row with the details. The row says which kind of tag you use:

- **A tag that moves** (`latest`, `1`, `1.27`) follows new releases, so the update may bring a newer version.
- **A pinned tag** (an exact version such as `1.27.3`) names one release. The publisher rebuilt it, so the version stays the same.

How the check runs:

- {{app}} checks once a day on its own. An admin can turn this off with **Check for image updates** under **Settings**, then **Policy**. See [Deployment policy](../operate/deployment-policy.md).
- Click **Check for updates** in the row to check right now. This needs permission to read the service.
- A check only asks the registry. Nothing is pulled and nothing restarts until you click **Update now**.
- **Update now** asks you to confirm, then redeploys the service. A redeploy of an image service pulls the tag again, so the service runs the image the registry serves now. It needs permission to deploy.
- If the registry has a releases page on GitHub for the image, the row has a **Release notes** link. {{app}} only shows the link for images on `ghcr.io` or Docker Hub that carry a GitHub source label. It does not fetch anything from GitHub.

The server's agent does the asking, so that server must be able to reach the registry. For a private registry the check uses the login you saved under **Settings**, then **Registries**. See [Registries](../operate/registries.md).

If the row says the agent is too old to check for image updates, update the agent on that server first. See [Update the software](../getting-started/update-the-software.md). An image pinned to a digest (`name@sha256:...`) cannot be checked, because it never changes. Services built from git or a zip show no update row.

## Scan the image for vulnerabilities

An image is made of packages, and packages sometimes have known security problems. A scan lists the known issues in the packages inside the image, taken from a public vulnerability database. It does not look at your own code, it cannot find unknown problems, and a clean result is not a guarantee.

The **Security** panel on the **Overview** tab shows the result: how many issues were found per severity (critical, high, medium and low), how many of them have a published fix, when the image was last scanned and the date of the vulnerability database that was used. Below that is a table of the findings with the package, the installed version, the version that fixes it (or **No fix yet**) and the severity. It lists the 200 most severe findings. If the scanner found more, a line under the filters says how many it reports in total. Use the severity buttons, **Fixable only** and the search box (an id or a package name) to narrow the list.

- Click **Scan now** to scan the image that the service runs. The scan runs in the background and can take several minutes, and the button reads **Scanning...** until it is done. You need permission to update the service.
- A critical or high issue that has a published fix shows a quiet **Fix available** badge in the service list and next to the service name.
- After a new deployment the panel says "Scanned before the last deployment, scan again." The old result stays visible, but the badge disappears, because the image may have changed.
- {{app}} can also scan once a week on its own. It is off by default. See [Deployment policy](../operate/deployment-policy.md).
- The scan runs on the service's own server, from the image that is already there. Nothing is sent to anyone. The first scan on a server downloads the scanner image (about 264 MB) and the vulnerability database (about 1.7 GB in the cache), so it takes longer.
- If the panel says the agent is too old to scan images, update the agent on that server first. See [Update the software](../getting-started/update-the-software.md).

## Good habits

- **Pin a version.** `nginx:1.27` is better than `nginx:latest`, because `latest` can change under you. {{app}} warns about unpinned images, and an organization can turn that warning into a block. A name without any tag, such as `node`, is saved as `node:latest`: the container engine would otherwise pull every tag of the repository.
- **Check the user.** {{app}} runs containers as a non-root user (id `10001`) with all extra Linux powers removed. Images that insist on running as root or on using ports below 1024, such as the standard `nginx` image, can fail to start. Look for an "unprivileged" variant or see [Resources and security](./resources-and-security.md).
- **Set the start command only if you must.** The **Command**, **Arguments** and **Working directory** fields in the **Advanced** section are optional. Leave them empty to use what the image already defines.

## Common problems

- **Stuck on Pulling image, then Failed.** The name or tag is wrong, or the image is private. Check the spelling and add registry credentials. The **Deployments** tab shows the error text.
- **"The image ... carries labels that are reserved".** The image has `LABEL wcws.io/...` lines for names {{app}} keeps for its own state (such as `wcws.io/routing`). They would let the image speak for {{app}}, so the deploy is refused. Remove those lines from the Dockerfile and build the image again.
- **Registry is not on the allowlist.** An admin has limited which registries may be used. Ask them to allow it in **Settings**, then **Policy**.
- **The container starts and stops again.** Open **Logs**. A permission error usually means the image expects to run as root. See [Resources and security](./resources-and-security.md).
- **The domain gives a 404 or a certificate error.** Check that the domain's port matches the port the program listens on, and that DNS points at the server. See [Domains and HTTPS](./domains-and-https.md).

## The quick way

Open **Projects**, click **New app or database** and choose **App from a Docker image**. Type the image name, check the port, add variables, a database and a domain on the same page, and click **Deploy**. Private images use the registry you pick under **Registry login**. All other settings are under **Advanced settings**. See [Deploy your first app](../getting-started/deploy-your-first-app.md).
