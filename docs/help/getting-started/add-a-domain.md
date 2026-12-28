---

title: Add a domain
summary: Give your app a web address such as app.example.com, with HTTPS, by creating a DNS record and adding the domain to the service.
order: 100
tags: [domain, dns, https, certificate]
audience: beginner
---

Right now your app is running, but nobody can reach it by name. In this guide you give it an address like `app.example.com`. You will create a DNS record at your domain provider, add the domain to the service, and let {{app}} get the padlock (HTTPS certificate) for you.

## What you need

- A service that has been deployed and shows **Running**. See [Deploy your first app](deploy-your-first-app.md).
- A domain name you control, such as `example.com`, and access to its DNS settings.
- The public IP address of the app server (not the control server). It is on the server's page, or in your cloud provider's dashboard. In this guide it is `203.0.113.25`.
- Ports 80 and 443 open on the app server.
- An **ACME contact email** set in **Settings** under **Policy**, so certificates can be requested. See the note at the end of [Connect your first server](connect-your-first-server.md).

## Steps

### 1. Create the DNS record

DNS is the internet's phone book. An **A record** says "this name lives at this IP address".

1. Log in to your DNS provider (where you manage `example.com`).
2. Add a record:
   - **Type**: `A`
   - **Name**: `app` (so the full name is `app.example.com`)
   - **Value**: `203.0.113.25`, the app server's IP address
3. Save it.
4. Wait a few minutes. From your laptop, check it:

   ```bash
   nslookup app.example.com
   ```

   The answer must show `203.0.113.25`.

> **Tip:** If you plan to run many apps, add a wildcard record once, for example `*.apps.example.com` pointing at the same IP. Then any name under `apps.example.com` works without another DNS change.

> **Note:** If you use Cloudflare, set the record to **DNS only** (grey cloud) for now. The orange cloud puts Cloudflare between visitors and your server, which can get in the way of certificate requests. See [Cloudflare and DNS providers](../apps/cloudflare-and-dns-providers.md).

### 2. Add the domain to the service

1. Open **Projects**, pick your project and the `production` environment, then click your service.
2. Click the **Domains** tab.
3. Click **Add domain**. A new row appears with four fields: **Hostname**, **Port**, **Path** and **HTTPS**.
4. In **Hostname**, type `app.example.com`.
5. In **Port**, choose the port your app listens on, for example `8080`. It lists the ports you exposed on the **Ports** step.
6. Leave **Path** as `/`. That sends every request for this name to the app.
7. Leave the **HTTPS** switch on. That asks for a free Let's Encrypt certificate and sends plain http visitors to https.
8. Leave the **Wildcard**, **DNS provider** and **Certificate** options alone for now. They are for special cases covered in [Domains and HTTPS](../apps/domains-and-https.md).

### 3. Save and deploy

1. A bar appears with the buttons **Discard** and **Review and save**. Click **Review and save**.
2. A window called **Review and save** shows what will change. Optionally add a **Revision note**, for example `Add app.example.com`.
3. Click **Save revision**.
4. Click **Redeploy** at the top of the service page to make the change live.

The edge proxy on the server now knows about the name and asks Let's Encrypt for a certificate. This only works when the DNS record is correct and port 80 is open on the server.

## What you should see

- Opening `https://app.example.com` in your browser shows your app, with a padlock.
- Opening `http://app.example.com` redirects to `https://`.
- The **Overview** tab of the service lists the domain under **Domains**.

The first request can take up to a minute while the certificate is issued.

## Common problems

- **"This site can't be reached".** The DNS record is missing or wrong. Run `nslookup app.example.com` and compare the answer with the app server's IP address.
- **A certificate warning appears.** The certificate is not ready yet. Wait a minute and reload. If it stays, check that port 80 is open on the app server and that the ACME contact email is set in **Settings**, **Policy**.
- **A "502" or "Bad gateway" message.** The proxy cannot reach your app. Check the **Port** in the domain row matches the port the app listens on, and that the service is **Running**.
- **The name shows someone else's page or an old server.** The DNS record still points elsewhere, or your computer cached the old answer. Wait and try again from your phone on mobile data.
- **Saving shows a red message.** The message names the field. A common one is a hostname already used by another service. Each name can belong to only one service.
- **I use Cloudflare and it fails.** Turn the proxy (orange cloud) off for the record, or follow [Cloudflare and DNS providers](../apps/cloudflare-and-dns-providers.md).

## What to read next

- [Domains and HTTPS](../apps/domains-and-https.md) for wildcards, www redirects and your own certificates.
- [Redirects and basic auth](../apps/redirects-and-basic-auth.md) to redirect `www` or add a password to a page.
