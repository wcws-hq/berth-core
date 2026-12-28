---

title: Domains and HTTPS
summary: Point a name like app.example.com at your server and get a free HTTPS certificate for it.
order: 90
tags: [domain, https, dns, certificate]
audience: beginner
---

A domain is the name people type to reach your app, such as `app.example.com`. When you add a domain to a service, {{app}} configures the proxy on your server (the edge proxy) to send visitors of that name to your app. For HTTPS, the proxy also asks Let's Encrypt for a free certificate and renews it automatically.

Two things must be true before it works: DNS must send the name to your server, and the server must be reachable on ports 80 and 443.

> **Note:** A hostname is claimed by the first service that uses it. {{app}} does not check that you own the domain, so another organization on the same instance cannot be stopped from naming a host you plan to use. If a name is refused with "is already used by another service", the message never says which organization or service has it. Use names you control and point DNS only at servers you run.

## What you need

- A running service that exposes a port. See [Ports and networking](./ports-and-networking.md).
- A domain name you control, and access to its DNS settings at your registrar or DNS host.
- The public IP address of the server that runs the service. {{app}} does not show the IP, so copy it from your hosting provider's dashboard.
- Ports 80 and 443 open to the internet on that server. Port 80 is needed for the certificate check, and port 443 is for visitors.
- An ACME contact email, which is the address Let's Encrypt uses for your account. An admin sets it under **Settings**, then **Policy**, in the **Domains and certificates** block (field **ACME contact email**). Set it before the first deploy of a domain with HTTPS. Without it the server cannot request certificates.

## Step 1: Point the name at your server

If you added a Cloudflare token under **Settings**, then **DNS providers**, you can skip this step: **Validate DNS** can create the record for you with one click, or {{app}} can create missing records on its own when an admin turns that on. See [Set the DNS record automatically](#set-the-dns-record-automatically) below. Otherwise, at your DNS host, create a record:

| Type | Name                                                     | Value                                                              |
| ---- | -------------------------------------------------------- | ------------------------------------------------------------------ |
| A    | `app` (or `app.example.com`, depending on your DNS host) | the public IPv4 address of your server, for example `203.0.113.10` |

If the server has an IPv6 address, add an `AAAA` record too. DNS changes can take a few minutes to spread. To check, run this on your own computer:

```bash
dig +short app.example.com
```

It should print your server's IP.

## Step 2: Add the domain to the service

1. Open the service and click the **Domains** tab.
2. In the **Domains** section, click **Add domain**.
3. In **Hostname**, type `app.example.com`.
4. In **Port**, pick the port your app listens on. The list shows the ports you added under **Ports**. A domain can only point to a port the service exposes.
5. Leave **Path** as `/` to serve the whole site. Use something like `/api` to send only that part of the site to this service. The path is not removed before the request reaches your app, so the app still sees `/api/...`.
6. Keep the **HTTPS** switch on.
7. Click **Review and save**, then **Save revision**, then **Redeploy**.

## What you should see

- Opening `https://app.example.com` shows your app with a padlock. Opening the `http://` address redirects to `https://`.
- The first certificate can take up to a minute after the deploy, because the proxy has to prove to Let's Encrypt that it controls the name.
- The **Overview** tab lists the domain under **Domains**, for example `port 3000, HTTPS`.

## Check the DNS record

On the **Domains** tab, each domain row has a **Validate DNS** button. It looks up the A and AAAA records of the name and compares them with the address your server connects to {{app}} from. Nothing is checked until you click, and nothing repeats on its own. The service must be saved first, because the check belongs to a saved service.

The badge tells you what it found:

- **Points here**: every record matches your server. You are done.
- **Wrong address**: the name points somewhere else, or at a private address that visitors on the internet cannot reach. The note lists what it found and what your server's address is. Private addresses are never shown, only counted.
- **Not resolved**: the name has no A or AAAA record yet, or the lookup failed. Add a record that points to your server and check again. DNS changes can take a few minutes to spread.
- **Behind Cloudflare**: the name resolves to Cloudflare, so its address cannot be compared with your server. This is the normal setup with the orange cloud on. Make sure the record in Cloudflare points at your server, and set the Cloudflare SSL mode to **Full** or **Full (strict)**; **Flexible** causes redirect loops. The HTTP certificate check works through the proxy. If no certificate appears, or Cloudflare shows error 525, check that record first, then consider a Cloudflare Origin Certificate. See [Cloudflare and other DNS providers](./cloudflare-and-dns-providers.md).
- **Cannot compare**: {{app}} does not know your server's public address. This happens when the server connects from the same machine or from a private network. Check by hand that one of the listed addresses is your server. The check never guesses.

Names that only exist inside a network, such as `localhost` or names ending in `.internal` or `.local`, are refused and never looked up. For a wildcard domain, the check looks up a sample name under it.

## Set the DNS record automatically

If you added a Cloudflare token under **Settings**, then **DNS providers**, {{app}} can set the record for you. See [Cloudflare and other DNS providers](./cloudflare-and-dns-providers.md).

- **When a domain has no record yet**, **Validate DNS** shows "Create A record app.example.com to 203.0.113.10" and a **Fix DNS with** button. If an admin turned on **Set DNS records automatically** (it is off by default), {{app}} creates that `A` record by itself when the service is saved or deployed. The domain row then says "{{app}} created the DNS record for app.example.com." If it could not, the row says why and adds "The domain was saved anyway." Nothing is blocked.
- **When a record exists but points somewhere else**, {{app}} never changes it on its own. **Validate DNS** shows the exact change, for example "Change A record app.example.com from 203.0.113.11 to 203.0.113.10", and a **Fix DNS with** button next to it. Click it to make that change, and the check runs again by itself.
- **When the record is already right**, a quiet line says what {{app}} sees at the provider.
- With the www redirect on, the check also covers the `www` name (or the bare name, for a `www` row), on its own line below, with its own **Validate DNS** button.

Only `A` records are created or changed, only for hosts of your services, and {{app}} never deletes a record. A record of another type on the name, such as a `CNAME`, or several `A` records, is left alone and the row says so. The line that shows the change says whether the record will be proxied by Cloudflare. A proxied record resolves to Cloudflare addresses, so the check then reports **Behind Cloudflare**. The automatic part is off by default, because it writes to your DNS zone; an admin turns it on with **Set DNS records automatically** under **Settings**, then **Policy**. **Fix DNS** needs permission to update the service and to read DNS providers. If no token can see the zone, the row says so and links to the DNS providers page.

## Several domains and paths

- A service can have up to 32 domains. Add the bare name and the `www` name as two rows, or use the www redirect described in [Redirects and basic auth](./redirects-and-basic-auth.md).
- When you type a bare domain such as `example.com` and the www redirect is off, the form turns it on as **www to bare domain**. Visitors of `www.example.com` are then sent to `example.com`. The `www` name needs its own DNS record, and the **Domains** tab says so. {{app}} can set that record too. You can pick another redirect, or turn it off, and the form keeps your choice.
- Two services can share a hostname only on different paths. A host and path pair that another service already uses is refused with "is already used by another service".
- A service marked **Internal** under **Placement** has no routes, so domains have no effect on it.

## Other ways to get a certificate

- Your own certificate, for a name from a private authority or a purchased wildcard: [Custom certificates](./custom-certificates.md).
- A wildcard certificate (`*.example.com`) or a server that cannot open port 80: [Cloudflare and other DNS providers](./cloudflare-and-dns-providers.md). A DNS provider on a domain is only for these two cases. On a single-server install, where {{app}} and your apps share one proxy, DNS challenges and wildcard certificates are not available and the form refuses them.

## Kubernetes

On a Kubernetes cluster, {{app}} creates Ingress objects and the cluster's own certificate setup issues certificates. A service on a cluster cannot name a DNS provider. For a wildcard name there, attach a custom certificate.

## Local testing

Names ending in `localhost` (for example `app.localhost`) resolve to your own machine and never get a certificate. Use them only when testing on your computer.

## Common problems

- **The browser says the site cannot be reached.** DNS does not point at the server yet, or ports 80 and 443 are blocked by a firewall. Check with `dig` and with your hosting provider's firewall.
- **The browser warns the certificate is invalid.** The certificate has not been issued yet. Wait a minute and reload. If it stays broken, DNS or port 80 is the usual cause. Let's Encrypt also limits how many certificates it issues per domain per week, so fix DNS before retrying many times.
- **404 page not found.** The domain's port or path does not match the app. Check **Port** and **Path**.
- **"targets port 3000, which the service does not expose".** Add the port under **Ports** first.
- **The save says "A wildcard domain needs a DNS provider (or a custom certificate)".** See the DNS providers guide linked above.
- **Cloudflare proxy is on (orange cloud).** This is the normal setup and it works with the default HTTP certificate check. Visitors talk to Cloudflare first, so set the Cloudflare SSL mode to **Full** or **Full (strict)**. **Flexible** causes redirect loops. Leave the **DNS provider** of the domain on **None**. See [Cloudflare and other DNS providers](./cloudflare-and-dns-providers.md).
