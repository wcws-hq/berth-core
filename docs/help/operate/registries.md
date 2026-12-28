---

title: Connect a private image registry
summary: Store the login for a private container registry once, so your services can pull private images and multi-server or Kubernetes git builds can push to it.
order: 30
tags: [registry, images, credentials]
audience: intermediate
---

A container registry is a place that stores container images, the packaged form of an app. Public registries need no login. A private registry, such as your company account on `ghcr.io` (GitHub's registry) or a registry you run yourself, does. In {{app}} you save that login once under **Registries**, and any service can then use it.

## What you need

- The address of the registry, for example `ghcr.io` or `registry.example.com:5000`.
- A username and a password or access token for it. For most hosted registries a token with read access is safer than your personal password. If git builds should push images, the token needs write access as well.
- Permission to manage registries. Owners and admins have it by default.

## Add a registry

1. Open **Settings** and choose the **Registries** tab.
2. Click **Add registry**. If the list is empty, the button is in the empty state too.
3. Fill in the form:
   - **Name**: anything that helps you recognize it, for example `GitHub container registry`.
   - **Host**: the host name and optional port, with no `https://` in front. Example: `ghcr.io`.
   - **Username**: for example `deploy-bot`.
   - **Password or token**: paste the secret.
4. Save it.

The login is encrypted before it is stored and is never shown again. To change it later, open the entry and type a new value in **New password or token**. Leave the field empty to keep the stored one.

The list has a **Connection** column. Click **Test** on a row to check that the registry accepts the login. Entries that were never tested show **Not tested**.

## Use the registry in a service

When you create or edit a service whose image comes from a private registry, choose this registry in the **Registry credentials** field of the **Source** section. The agent on the server then logs in with it to pull the image. See [Deploy from an image](../apps/deploy-from-an-image.md).

For builds from git, {{app}} pushes the finished image to a build registry. You choose the build registry host in **Settings**, **Policy**, under **Build and scan**, in the field **Build registry**. The credentials come from the registry entry that has the same host. See [Deployment policy](deployment-policy.md).

## Limit where images may come from

In **Settings**, **Policy**, the field **Allowed registries** lists the hosts that services may pull from, one per line. Leave it empty to allow any registry. The switch **Block the latest tag** rejects images without a pinned tag or digest instead of only warning about them. Both are checked on every deploy, on Docker and on Kubernetes.

## A registry on your own network

A registry on `localhost` or a private network address is refused at first, because it could be used to make {{app}} send requests to internal systems. If you run one on purpose, turn on **Allow local registries** in **Settings**, **Policy**, under **Build and scan**. The registry form reminds you when this switch is off and a test would be refused.

## Delete a registry

Click the delete icon on its row. The stored login is removed. A registry that a service still pulls from cannot be deleted. The error lists those services, so you can switch them to another source first.

## What you should see

- The new entry in the list with its host and username.
- After a test, a success badge in the **Connection** column.
- On the next deploy of a service that uses it, the image is pulled without an authorization error.

## Common problems

- **The test says unauthorized.** The token is wrong, expired, or lacks read access. Create a new token at the registry and enter it as **New password or token**.
- **The registry cannot be added or tested because it is local.** Turn on **Allow local registries** in the policy.
- **A deploy is refused because of the registry.** The host is not in **Allowed registries**. Add it there or clear the list.
- **The deploy is refused for the `latest` tag.** Pin a version tag or a digest, or turn off **Block the latest tag**.
