---

title: Redirects and basic auth
summary: Send visitors from one address to another, and put a username and password in front of a service.
order: 100
tags: [redirect, www, basic-auth, security]
audience: intermediate
---

Two small features on the **Domains** tab help with common web chores. Redirects send a visitor from one address to another. Basic auth makes the browser ask for a username and password before any page of the service loads.

## What you need

- A service with at least one domain. See [Domains and HTTPS](./domains-and-https.md).
- For basic auth, permission to create secrets, because each password is stored as a secret.

## Redirect www to the bare domain

Most sites pick one canonical name, for example `example.com`, and send `www.example.com` there.

1. Open the service and click the **Domains** tab.
2. Make sure the service has a domain listed without `www.`, for example `example.com`.
3. In the **Redirects** section, set **www redirect** to **www to bare domain**.
4. Click **Review and save**, **Save revision**, then **Redeploy**.

The other choice, **Bare domain to www**, works the other way round: for each domain listed with `www.`, visitors of the bare name are sent to the `www` name. **Off** serves domains exactly as listed.

Also point DNS for the redirecting name (`www.example.com`) at your server. Visitors have to reach the server before it can send them anywhere. When you type a bare domain on the **Domains** tab and the redirect is off, the form turns **www to bare domain** on for you, and {{app}} can set the `www` record when a Cloudflare token can see the zone. See [Domains and HTTPS](./domains-and-https.md).

## Add a rule for one address

Use this to move an old page.

1. In the **Redirects** section, click **Add redirect**.
2. **From host**: leave empty to apply to every domain of the service, or pick one, for example `shop.example.com`.
3. **From path**: leave empty for the whole host, or enter a prefix such as `/old-catalog`.
4. **Target URL**: enter the full destination, for example `https://shop.example.com/catalog`.
5. Set **Permanent**. On sends status 301, which browsers and search engines remember. Off sends 302, a temporary redirect.
6. Turn on **Keep path** to add the rest of the visitor's path and query string to the target. For example, with from path `/old` and target `https://shop.example.com/new`, a visit to `/old/shoes?size=9` goes to `https://shop.example.com/new/shoes?size=9`.
7. Save the revision and redeploy.

Good to know:

- You can have up to 16 rules. Rules are checked before the service's own routes.
- The target must be an `http` or `https` address with a plain hostname, an optional port and an optional path. It cannot contain a username, a `#` fragment, a `$` sign, quotes or spaces. With **Keep path** on, the target cannot have its own query string.
- {{app}} checks for loops, where A sends to B and B sends back to A, and refuses to save them.
- A host that a redirect claims cannot be served or redirected by another service.
- Redirects are never behind basic auth.

## Put a password in front of a service

Basic auth is a login box built into every browser. It is handy for a staging site, an admin tool, or a preview that should not be public.

1. Open the service and click the **Domains** tab.
2. In the **Basic auth** section, click **Add user**.
3. Type a username, for example `ops-readonly`. Use letters, digits and the characters `.`, `_`, `@`, `+` and `-`, up to 64 characters.
4. In the password cell, click **Generate password** to let {{app}} make a strong one, or **Enter my own**.
5. If you generated one, **copy it now**. It is shown once. The cell tells you the secret name it is stored under.
6. Add more users the same way, up to 32.
7. Click **Review and save**, **Save revision**, then **Redeploy**.

Each password is kept as an environment secret. When you deploy, the control plane hashes it with bcrypt and sends only the hash to the server, so the password itself is not stored in the service settings. Passwords must be 8 to 72 characters long.

To change a password later, click **Rotate** on that user's row and redeploy.

## What you should see

- Opening the service address makes the browser show a login prompt. The right username and password show the app. Wrong ones show "401 Unauthorized".
- A redirect rule sends the browser to the new address. You can check from your computer:

  ```bash
  curl -I https://shop.example.com/old-catalog
  ```

  The reply shows `301` and a `Location:` line with your target.

## Limits and tips

- Basic auth covers every domain of the service. It cannot protect only one path.
- Basic auth sends the password with each request. Keep **HTTPS** on for the domain.
- Removing a user only removes the reference. The secret stays in the environment until you delete it on the **Secrets** page.
- A service with no domains cannot use basic auth, because there is nothing to protect.
- Health checks run inside the server and are not affected by basic auth.
- A service that scales to zero and has basic auth still asks for the password first: a request without it is answered 401 and does not wake the service. After a correct login the service wakes and the request is answered normally.

## Common problems

- **"A redirect without a host applies to the service's domains, and the service has none."** Add a domain first, or set **From host**.
- **"... is already used by another service."** Another service already answers for or redirects from that host.
- **The save mentions a redirect loop.** Two rules point at each other. Change one target.
- **Storing a password needs the secret:create permission.** Ask an organization admin.
