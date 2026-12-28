---

title: Preview deployments
summary: Give every pull request its own temporary copy of your app, with its own address, and remove it when the pull request closes.
order: 250
tags: [preview, pull-request, git, webhook]
audience: intermediate
---

A preview deployment is a short-lived copy of your app built from the code of one pull request. Reviewers can click a link and try the change before it is merged. When the pull request is closed or merged, {{app}} removes the copy.

## What you need

- A service built from a **Git repository** (not from an image or a zip), with a **Git provider** selected on its **Source** step. See [Deploy from a Git repository](./deploy-from-git.md).
- A webhook on your repository that sends **pull request** events to {{app}}, unless the provider is a GitHub App, where webhooks are automatic. See [Git providers and webhooks](../operate/git-providers-and-webhooks.md).
- A running service. Previews are only made for services that are running.
- DNS that can resolve the preview addresses. See "DNS and certificates" below.

## Set the webhook

1. Go to **Settings**, then **Git providers**.
2. On the row of your provider, open the webhook and repositories panel. It has three tabs: **Repositories**, **Webhook** and **Deliveries**.
3. On **Webhook**, click **Reveal webhook details**. You see the **Payload URL**, the **Secret**, the **Content type** (`application/json`) and the **Events** to send. Revealing is written to the audit log.
4. In your repository settings at the Git host, add a webhook with those values. Send both push and pull request events. For GitHub the events are `push` and `pull_request`. Gitea, GitLab and Bitbucket use their own names, which the panel lists for your provider.

A provider connected as a GitHub App needs none of this. Its **Webhook** tab says "Webhooks are automatic", and pull request events arrive for every repository you installed the app on.

## Turn previews on

1. Open the service and click **Configuration**.
2. Scroll to **Triggers**.
3. Turn on **Pull request previews**. Triggers need a Git provider on the service. If none is selected, the section tells you to link one in **Source**.
4. Changes in this section apply immediately and do not create a revision.

Triggers also has **Deploy on push**, which redeploys the main service when its branch changes.

## What happens

Say your service `storefront-api` tracks the branch `main` and has the domain `shop.example.com`. A teammate opens pull request number 12 against `main`:

1. {{app}} receives the webhook and checks the pull request is meant for `main`, the branch the service tracks, and comes from a branch in the same repository. Pull requests from forks are ignored.
2. It creates a service named `storefront-api-pr-12` in the same environment, builds the pull request's branch, and deploys it.
3. The preview gets the address `pr-12.shop.example.com`.
4. Each time the pull request branch gets a new commit, the preview is redeployed.
5. When the pull request closes, the preview service is deleted, along with its volumes.

On the **Deployments** list, preview deployments are marked with the trigger **preview** and a note like "Preview of pull request 12".

## What a preview keeps and what it drops

A preview is a copy of the settings of the main service, with these changes:

- **Domains** get the `pr-<number>.` prefix.
- **Dropped**: a custom certificate chosen on a domain, all redirect rules and the www redirect, published host ports, and wildcard domains, because those would clash with the main service or have no preview form.
- **Kept**: environment variables and secrets, basic auth, config files, DNS provider choices, resources and volumes. Volumes are new and empty.

> **Warning:** A preview receives the same environment variables and secrets as the main service. If the main service talks to your production database, so does every preview. Point previews at a safe database by running the main service in a staging environment, or by using an environment variable that your staging setup controls.

Databases have no previews, and a preview cannot have previews of its own.

## DNS and certificates

The address `pr-12.shop.example.com` must reach your server.

- The easiest way is a wildcard DNS record for the service name: type `A`, name `*.shop`, value your server's IP. Then every `pr-<number>` host works. Hosts like `pr-12.shop.example.com` are covered by `*.shop.example.com`, but not by `*.example.com`.
- Each preview host needs its own certificate, because a custom certificate and wildcard domains are not carried over. Let's Encrypt limits how many certificates a domain can get per week, so a very busy repository may hit that.
- If the domain uses a **DNS provider**, the preview uses it too, and the certificate is obtained by DNS challenge for each preview host. See [Cloudflare and other DNS providers](./cloudflare-and-dns-providers.md).

## What you should see

- A new service `storefront-api-pr-12` appears in the environment's **Services** list within a minute of opening the pull request.
- Its **Deployments** tab shows a build, then **Succeeded**.
- `https://pr-12.shop.example.com` opens the preview.
- On **Settings**, **Git providers**, the **Deliveries** tab shows the delivery with its outcome (**processed**, **ignored** or **failed**).
- After the pull request closes, the preview service is gone.

## Common problems

- **Nothing happens when I open a pull request.** Check the **Deliveries** tab. No delivery means the webhook is missing or points at the wrong address. An **ignored** delivery usually means the pull request does not target the tracked branch, comes from a fork, previews are off, or the service is stopped.
- **The preview builds but the address does not open.** DNS does not resolve the `pr-` host. Add a wildcard record.
- **"A service named ... already exists in this environment".** Rename the clashing service.
- **The preview is not removed.** Removal depends on the close event reaching {{app}}. Check **Deliveries**. You can delete a stuck preview from its **Danger zone**.
- **Too many previews use up the server.** Each preview is a full copy that needs CPU and memory. Lower the resources on the main service or close old pull requests. See [Resources and security](./resources-and-security.md).
