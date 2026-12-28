---

title: Cloudflare and other DNS providers
summary: Add a Cloudflare token so {{app}} can set your DNS records, and use a DNS provider for wildcard certificates, with the exact token permissions.
order: 120
tags: [dns, cloudflare, wildcard, https, route53]
audience: intermediate
---

A DNS provider token does up to two jobs in {{app}}:

1. **It sets DNS records for you.** With a Cloudflare token, {{app}} creates the `A` record of a domain that has none, and offers a one-click **Fix DNS** when the record points somewhere else. This works for every domain of your services, with no setting on the domain.
2. **It gets wildcard certificates.** Let's Encrypt cannot give you `*.example.com` by visiting the site over port 80. For that it wants proof through DNS: your proxy writes a short-lived record into your zone. Only a wildcard, or a server that cannot open port 80, needs a DNS provider on the domain.

Most setups need only the first job. The normal setup is a Cloudflare token under **Settings**, **DNS providers**, the orange cloud (Cloudflare proxy) on, the Cloudflare SSL mode on **Full** or **Full (strict)**, and the **DNS provider** of each domain left on **None**. The certificate then comes from the normal HTTP check, which works through the proxy.

## What you need

- A domain whose DNS is hosted at Cloudflare for automatic records. For certificates through DNS, the supported providers are **Cloudflare**, **Amazon Route 53**, **DigitalOcean** and **Hetzner DNS**.
- Admin access to that provider, to create an API token.
- A service on a **Docker** server for DNS certificates. Kubernetes clusters cannot use this, see the limits below.
- For DNS certificates: the ACME contact email set under **Settings**, then **Policy**, in the **Domains and certificates** block. Without it the save is refused with "DNS challenges need an ACME account".
- Permission to manage DNS providers (`dnsProvider` permissions) and to update the service.

## Step 1: Create the Cloudflare token

The token needs exactly two permissions, on the zones you serve:

- **Zone: DNS: Edit**, so {{app}} can add and change records, and the proxy can add and remove the temporary challenge record of a wildcard.
- **Zone: Zone: Read**, so it can find the zone for your domain.

In Cloudflare:

1. Sign in and open **My Profile**, then **API Tokens**.
2. Click **Create Token**, then **Create Custom Token**.
3. Name it, for example `berth-dns`.
4. Under **Permissions**, add a row: **Zone**, **DNS**, **Edit**. Add a second row: **Zone**, **Zone**, **Read**.
5. Under **Zone Resources**, choose **Include**, **Specific zone**, then pick `example.com`. Scope it to the zones you serve, not to your whole account.
6. Create the token and copy it. Cloudflare shows it only once.

> **Note:** Cloudflare changes its screens now and then. If a label has moved, look for the same two permissions: edit DNS records, and read zones.

## Step 2: Add it to {{app}}

1. In the left menu, click **Settings**, then the **DNS providers** tab.
2. Click **Add DNS provider**.
3. For **Provider**, choose **Cloudflare**.
4. For **Name**, enter something that tells you what it is, for example `Production zones`.
5. Paste the token into **API token**.
6. Click **Add provider**.

The token is stored encrypted and is never shown again.

## Step 3: Test it

On the row of the new provider, click **Test**. {{app}} makes one read-only call to Cloudflare and reports back:

- Success: "The credentials work. Zones they can see: example.com." The **Last test** column shows a green badge.
- "Cloudflare rejected the credentials (HTTP 403)": the token is wrong or lacks a permission.
- "The credentials work, but they cannot see any DNS zone": the token is valid, but it is not scoped to your zone. Fix the **Zone Resources** of the token.

## Automatic DNS records

Once a token can see the zone of a domain, {{app}} uses it for the records of that domain. You do not pick the provider on the domain.

- **A record is missing.** If an administrator turned on **Set DNS records automatically** (it is off by default, see below), then when a service is saved or deployed with a domain that has no DNS record yet, {{app}} creates it, pointing at the public address of the service's server. The domain row on the **Domains** tab then says that the record was created. If it could not, the row says why and that the domain was saved anyway. The save is never blocked. With the setting off, **Validate DNS** shows the missing record and the same **Fix DNS** button.
- **A record exists but points elsewhere.** {{app}} never changes an existing record on its own. Click **Validate DNS** on the domain row. If the token can see the zone, the row shows the exact change, for example "Change A record app.example.com from 203.0.113.11 to 203.0.113.10", and a **Fix DNS with** button. Click it to make that change. The check then runs again by itself.
- **The record is already right.** A quiet line says what {{app}} sees at the provider.
- **The www name.** With the www redirect on, `www.example.com` needs its own record too. The **Validate DNS** area of the domain shows a second check for it, with its own **Fix DNS** button, and automatic creation covers it as well when it is on. See [Redirects and basic auth](./redirects-and-basic-auth.md).

What {{app}} will and will not do:

- It creates and changes `A` records only, and only for hostnames of your services. It never deletes a record.
- A record of another type on the name (a `CNAME`, an `AAAA`) or several `A` records are left alone. The row explains.
- Automatic records work with **Cloudflare** tokens only for now. Route 53, DigitalOcean and Hetzner tokens are used for certificates only.
- Automatic creation is **off by default**, because it writes to your DNS zone. An admin turns it on with **Set DNS records automatically** under **Settings**, then **Policy**. The **Fix DNS** button works either way.
- **Fix DNS** needs permission to update the service and to read DNS providers. Without the second one the button gives a permission message.
- If no token of yours can see the zone, the row says so and links to **Settings**, **DNS providers**.

A proxied record (orange cloud) resolves to Cloudflare addresses. **Validate DNS** then reports **Behind Cloudflare**, which is expected.

## The DNS provider on a domain

On a domain row, the **DNS provider** picker is only for certificates through a DNS challenge. Leave it on **None** for a normal domain, including one behind the Cloudflare proxy. Use it only when:

- the domain is a **wildcard** (`*.example.com`), or
- the server cannot open **port 80** to the internet.

To let {{app}} set your DNS records you do not need to pick anything there. The token under **Settings**, **DNS providers** is used automatically.

## Use it on a wildcard domain

1. Create the DNS record for your subdomains. In Cloudflare DNS for `example.com`, add an `A` record with the name `*` and the public IP of your server, for example `203.0.113.10`. If you also want the bare name, add an `A` record for `@` to the same IP.
2. Open the service and click the **Domains** tab.
3. Click **Add domain**.
4. For **Hostname**, type `*.example.com`. Or type `example.com`, then turn on the **Wildcard** switch, which turns the name into `*.example.com`.
5. Pick the port your app listens on. Keep **HTTPS** on.
6. In the **DNS provider** row under the domain, pick `Production zones`.
7. Click **Review and save**, **Save revision**, then **Redeploy**.

## What you should see

- The first deploy of a wildcard takes a little longer, because the proxy has to write a temporary `_acme-challenge` record, wait for Let's Encrypt, and remove it.
- `https://shop.example.com` and `https://blog.example.com` both open with a valid certificate, and no further setup is needed for new subdomains.
- On the **DNS providers** page, the **Used by** column lists your service.

A wildcard covers direct subdomains only. `example.com` itself and `a.b.example.com` are not covered. Add `example.com` as a second domain with the same **DNS provider** if you need it. If you also add a domain with its own exact name, that domain wins over the wildcard.

## Other providers

Route 53, DigitalOcean and Hetzner DNS are used for certificates through a DNS challenge only. {{app}} does not set records at these providers.

| Provider        | What to enter                                                                                                                                           | Permissions it needs                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Amazon Route 53 | **Access key ID**, **Secret access key**, **Region** (default `us-east-1`; Route 53 is global, the region only tells the client where to sign requests) | `route53:ListHostedZones`, `route53:GetChange` and `route53:ChangeResourceRecordSets` on your zones |
| DigitalOcean    | **API token**                                                                                                                                           | A personal access token with read and write scope for domains                                       |
| Hetzner DNS     | **API token**                                                                                                                                           | A read and write token for the project that holds the zone                                          |

## Limits

- **Docker servers only for DNS certificates.** On Kubernetes, certificate resolvers are set up once for the whole cluster, so a service there cannot name a DNS provider. Upload a custom certificate for a wildcard on Kubernetes. See [Custom certificates](./custom-certificates.md).
- **One provider per kind per server.** The proxy on each server holds the credentials of one provider of each kind. Two Cloudflare providers cannot serve domains on the same server. Use one token whose **Zone Resources** include all the zones, or put the services on different servers. The save is refused if you try.
- **Not on a single-server install.** When apps run on the same machine as {{app}}, one shared proxy serves both the dashboard and your apps, and it is not started by the agent, so it cannot be given DNS credentials. DNS challenges and wildcard certificates are not available there, and the domain form refuses them. Use a custom certificate, or put services that need a wildcard on an extra server. Automatic DNS records still work.
- **A custom certificate and a DNS provider exclude each other** on one domain.
- **HTTPS must be on**, and the name must exist in public DNS. Names ending in `localhost` are refused.
- **Credentials live on the server** when a domain uses a DNS provider for certificates. They are sent to it in a signed command and kept in the proxy's environment, so anyone with root access to that server can read them. Scope the token to the zones you need.
- **Deleting a provider** is refused while a service uses it. Switch those domains to another provider or a certificate first. Servers keep the certificates they already hold until they expire.
- **Pull request previews** do not get a wildcard certificate. See [Preview deployments](./preview-deployments.md).

## Rotate the token

On the **DNS providers** page, click **Edit** on the row, paste the new token and click **Save changes**. {{app}} pushes the new credentials to the servers that use it. You do not need to redeploy.

## Common problems

- **"Cloudflare answered with HTTP 400" or "not its API response".** The token was pasted with extra characters. Paste it again without spaces.
- **The domain row says no DNS provider can see the zone.** The token is not scoped to that zone, or the zone is not at Cloudflare. Fix the **Zone Resources** of the token and use **Test** on the provider.
- **The domain row says a record of another type exists.** {{app}} does not touch a `CNAME` or several `A` records. Change the record in Cloudflare yourself.
- **The save says "a wildcard domain needs a DNS provider".** Pick one in the **DNS provider** row, or attach a custom certificate.
- **The save refuses a DNS provider or a wildcard on a single-server install.** See the limits above.
- **The certificate of a wildcard is not issued after a long wait.** Open the **Deployments** tab for errors. Typical causes are a token without **Zone: DNS: Edit**, a token scoped to the wrong zone, or a zone that is not hosted at Cloudflare.
- **Cloudflare proxy (orange cloud) is on for the records.** That is the normal setup. In Cloudflare, set **SSL/TLS** to **Full** or **Full (strict)** so Cloudflare accepts the certificate that your server serves. **Flexible** causes redirect loops.
