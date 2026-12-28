---

title: Connect GitHub, GitLab or another Git host
summary: Connect GitHub with one click through a GitHub App, or save an access token for any Git host, so that pushing code deploys your service.
order: 40
tags: [git, webhook, github, gitlab, deploy, github-app]
audience: intermediate
---

A Git provider is a service that hosts your source code, such as GitHub, GitLab, Gitea or Bitbucket. Connecting one lets {{app}} clone private repositories, list your repositories and branches in the dashboard, and deploy automatically when you push.

There are two ways to connect:

- **GitHub App (recommended, GitHub.com only).** {{app}} creates a GitHub App for you with one click. You choose which repositories it may read. {{app}} then uses short-lived tokens and receives pushes for every installed repository with no webhook to set up by hand.
- **Access token.** You paste a token from your Git host. This works with GitHub, GitLab, Gitea, Bitbucket and generic servers. You also add a webhook to each repository yourself.

Providers connected with a token keep working exactly as before. You can use both kinds side by side.

## Connect GitHub with a GitHub App

### What you need

- An account on GitHub.com. GitHub Enterprise Server is not supported by this path yet. Use an access token for it.
- Permission to add Git providers (owners and admins have it by default).
- Permission on GitHub to create an app. For an organization, that means being an owner of it, or asking an owner to approve the install.
- A public `https` address for {{app}}. GitHub must be able to reach it to send pushes, and it will refuse to deliver to a broken certificate.

### Steps

1. Open **Settings** and choose the **Git providers** tab.
2. Click **Connect provider**. The dialog opens on **GitHub App (recommended)**.
3. Optional: type an organization login in **Organization** to create the app under that organization instead of your own account.
4. Click **Continue to GitHub**. GitHub shows the app that {{app}} prepared. Check the name, which you may change, and confirm.
5. GitHub brings you back to {{app}}, then asks where to install the app. Pick your account or organization, and choose **All repositories** or only the ones you want.
6. GitHub returns you to the **Git providers** page. A message says the app is connected, and a new row appears with an **App** badge.

### What the app asks for, and why

| Permission    | Level | Why                                                             |
| ------------- | ----- | --------------------------------------------------------------- |
| Contents      | Read  | Clone your code and read files such as `compose.yaml`           |
| Metadata      | Read  | Required by GitHub for every app, and used to list repositories |
| Pull requests | Read  | Know which pull request a branch belongs to for previews        |

The app subscribes to the `push` and `pull_request` events. It never gets write access to your code. It is private to your account or organization, and it can only be installed there.

### Install the same app on another account

You do not need to create a second app. Open **Connect provider** again. Under **Apps {{app}} already created**, click **Install on another account**, and pick the other account or organization on GitHub. That adds one more provider row.

### Change which repositories the app can see

Change the selection in GitHub, under the app's installation settings. When GitHub sends you back, {{app}} refreshes its token so the new selection applies. A new repository is available to services right away.

## Connect with an access token

### Step 1: Create a token at your Git host

| Host        | What to create                                          | What it needs                               |
| ----------- | ------------------------------------------------------- | ------------------------------------------- |
| GitHub      | A fine-grained or classic personal access token         | Read access to the repositories you deploy  |
| GitLab      | A personal or project access token                      | The `read_api` and `read_repository` scopes |
| Gitea       | An access token                                         | Read access to repositories                 |
| Bitbucket   | An app password, plus the username that owns it         | Repository read access                      |
| Generic Git | An access token, sent as the HTTP password when cloning | Read access to the repository               |

### Step 2: Connect the provider

1. Open **Settings** and choose the **Git providers** tab.
2. Click **Connect provider**, then choose **Access token**.
3. Choose the **Provider** (GitHub, GitLab, Gitea, Bitbucket or Generic Git).
4. Type a **Name**, for example `GitHub (engineering)`.
5. **Server address**: leave empty for hosted GitHub and GitLab. Fill it in for a self-hosted server, always starting with `https://`. Gitea and Generic Git require it. Bitbucket does not take one.
6. **Username**: Bitbucket requires it. For the others it is optional and defaults to `git`.
7. Paste the token in the last field. Its label changes with the provider, for example **Personal access token** or **App password**.
8. Click the button at the bottom of the form.

{{app}} checks the token against the provider first. If the Git host refuses it, nothing is saved. When it works, the dialog says "Provider connected". Click **Later** if you want to set up the webhook another time.

> **Note:** Generic Git servers only support cloning over https. Repositories cannot be browsed, so type the repository address when you create a service.

### Step 3: Set up the webhook

This step is only for token providers. A GitHub App provider receives its webhooks automatically.

1. In the **Git providers** list, click the webhook icon on your provider's row. A panel opens with three tabs: **Repositories**, **Webhook** and **Deliveries**.
2. Open the **Webhook** tab and click **Reveal webhook details**. Showing the secret is recorded in the audit log. You need the permission to update Git providers.
3. You now see a **Payload URL**, a **Secret**, a **Content type**, the **Events** to send, and a **Signing** line that explains how the Git host presents the secret. These values hide themselves again after 30 seconds.
4. At your Git host, open the repository, go to its webhook settings, and add a webhook with these values:
   - Payload URL: the URL shown by {{app}}. It looks like `https://control.example.com/hooks/git/` followed by an id.
   - Content type: `application/json`.
   - Secret: the secret shown by {{app}}.
   - Events: the ones listed. For GitHub these are `push` and `pull_request`. For GitLab, "Push events" and "Merge request events". For Gitea, "Push" and "Pull request". For Bitbucket, repository push and the pull request events.

The Secret field has a different name at each host. GitHub, Gitea and Bitbucket sign each delivery with the secret. GitLab has a "Secret token" field and sends it as `X-Gitlab-Token`. A generic server must send a GitHub-style push payload signed with `X-Hub-Signature-256`, or the secret in the header `X-Webhook-Token`.

## Make a service use it

Create or edit a service with a git source and pick this provider. The service's **Triggers** section controls what a push does. See [Deploy from git](../apps/deploy-from-git.md) and [Preview deployments](../apps/preview-deployments.md).

Pick the provider first. Then click **Browse repositories** beside **Repository URL** to choose from the repositories the provider can see, which fills in the URL and the default branch. **Browse branches** beside **Branch, tag or commit** lists the branches of the repository in the URL. If the address you type belongs to a different host than the provider, {{app}} rejects it with an error. Generic Git providers cannot be browsed, so type the address.

## What you should see

- After connecting, the provider appears in the list with its name, kind, server and the date it was added. A GitHub App provider carries an **App** badge.
- In the panel, the **Repositories** tab lists the repositories the provider can see. Selecting one shows its branches.
- For a GitHub App provider, the **Webhook** tab says "Webhooks are automatic". Push a small change and the **Deliveries** tab shows a new row with an outcome.
- For a token provider, push a small change after the webhook is saved at the Git host, and the **Deliveries** tab shows a new row.

The outcomes mean:

- **processed**: the push was accepted and led to a deployment or a preview.
- **ignored**: the delivery was valid but nothing needed to happen. Examples: an event type that does not deploy, a deleted branch, or no service that watches that branch or those changed files.
- **failed**: something went wrong. The row shows a short reason. Payloads themselves are not stored.
- **received**: the delivery arrived and is still being handled.

## Delete a provider

Click the delete icon on its row. The stored credentials and the webhook secret are removed, and deliveries from this provider are rejected from then on. A provider that a service still clones from cannot be deleted. The error lists those services.

Deleting a GitHub App provider removes only the connection in {{app}}. It does not delete the GitHub App, and the app stays installed on your GitHub account. To remove it completely, open the app in your GitHub settings and uninstall or delete it there. {{app}} also keeps the app itself, so you can install it again on the same or another account without creating a new one.

## Common problems

- **The token is refused when connecting.** The token is wrong, expired, or has too few permissions. Create a new one with the scopes in the table above.
- **No repositories visible.** For a token, check its scopes and which account it belongs to. For a GitHub App, check which repositories you selected when you installed it.
- **The GitHub App page says the link expired.** The steps must be finished within 15 minutes, and each link works once. Click **Connect provider** and start again.
- **GitHub could not reach {{app}}.** The app sends pushes to your {{app}} address. It must be a public `https` address with a valid certificate. Behind a private network or a local address GitHub cannot deliver.
- **An organization owner has to approve the install.** GitHub shows "Installation requested". Ask an owner to approve it, then connect again.
- **The Git host reports the webhook delivery failed.** For a token provider, check that the Payload URL is reachable from the internet and that your {{app}} address has a valid certificate. Hosts refuse to deliver to a broken certificate.
- **Deliveries are marked failed.** For a token provider the secret probably differs. Reveal the details again and paste the secret exactly. For GitLab, use the "Secret token" field.
- **A push does not deploy.** Look at the delivery outcome. If it says ignored, check the service's branch and watched paths in **Triggers**.
- **A self-hosted server is rejected.** The server address must start with `https://`. GitHub Enterprise Server works with a token, not with the GitHub App path.
