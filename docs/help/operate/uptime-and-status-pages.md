---

title: Uptime checks and public status pages
summary: Create checks that probe your sites and ports on a timer, handle incidents and maintenance, and publish a status page your customers can read without signing in.
order: 80
tags: [uptime, status page, incidents, monitoring]
audience: intermediate
---

An uptime check asks a question every minute or so: "does this address still answer?" If the answer is no several times in a row, {{app}} calls the check down, opens an incident, and can send you a notification. A status page is a public web page that shows customers the result.

## What you need

- The address you want to watch, for example `https://shop.example.com/health`.
- Permission to create checks. Developers, admins and owners have it. Publishing a status page needs a separate permission that admins and owners have.
- A notification channel if you want alerts. See [Get alerts in Slack, email and more](notifications.md).

## Create a check

1. Open **Uptime** in the left menu.
2. On the **Checks** tab, click **New check**.
3. Type a **Name**, for example `Storefront home page`.
4. Choose a **Type**:
   - **HTTP**: requests a web address.
   - **TCP port**: tries to open a connection to a host and port, such as a database.
   - **TLS certificate**: watches how many days are left on a certificate.
5. Fill in the fields for that type (below).
6. Choose where the check runs from, then set the timing, and save.

### HTTP checks

- **Address**: the full URL, for example `https://shop.example.com/health`.
- **Method**: usually `GET`.
- **Expected status**: the codes that count as healthy. The default is `200-399`. You can list codes and ranges separated by commas, for example `200-299,301`.
- **Keyword**: optional text to look for in the response body. It needs the `GET` method, because a `HEAD` request has no body. Choose **Must appear in the response** or **Must not appear in the response**. Capital letters matter, and the first 512 KiB of the answer are searched.
- **Follow redirects**: only https redirects to the same host, up to three.
- **Verify the certificate**: turn this off only for a self-signed target you trust.

### TCP and TLS checks

- **Host**: for example `db.example.com`.
- **Port**: for a TLS check the default is 443.
- For a TLS check, **Warn when fewer than** (default 14 days) and **Critical when fewer than** (default 3 days) decide when it turns yellow or red.

### Where the check runs from

- **Control plane**: probes from the {{app}} server, from the internet side. Public addresses only. Private addresses and names ending in `.local` or `.internal` are refused when you save.
- **A server**: probes from one of your connected servers, from inside your network. It can reach private addresses. Choose the **Server** that should do the probing.

### Timing

- **Interval**: how often to probe, from 30 to 3600 seconds. The default is 60.
- **Timeout**: how long to wait for an answer, up to 30 seconds. The default is 10.
- **Retries**: how many failures in a row before the check is called down, up to 5. The default is 2. This is why one dropped packet does not wake anyone up.
- **Slow after**: optional, in milliseconds. Three slow answers in a row make the check **Degraded**.
- **Enabled**: a paused check keeps its history but is not probed.

An organization can have up to 200 checks.

> **Tip:** On a service, the **Uptime** tab has **Add checks from domains**. It creates one check for each public domain of that service.

## Read the Checks table

Each row shows the check, its **State**, **Latency**, the last result and an on/off switch. States are **Up**, **Degraded**, **Down**, **Waiting** (the first answer is pending), **Maintenance** and **Paused**. Use the test icon to run a check once without recording it.

A summary at the top counts checks and **Open incidents**.

## Incidents

Open the **Incidents** tab. Incidents open on their own when a check is confirmed down, and close when it recovers. You can also click **New incident** to tell users about a problem the checks cannot see, such as a slow supplier. Fill in a **Title**, **Status**, **Impact**, a **Message**, and the **Affected checks**. Later, use the update icon on the incident and **Post update** to add a line to its timeline.

## Maintenance windows

Open the **Maintenance** tab and click **Schedule maintenance**. Give it a **Title**, a **Starts** and an **Ends** time (in your local time, at most 14 days long), a **Message**, and the checks in the window. While a window is open, those checks keep running but their failures do not open incidents or send alerts, and status pages show maintenance instead of an outage.

## Create a status page

1. Open the **Status pages** tab and click **New status page**.
2. Type a **Title**, for example `Acme status`.
3. Choose the **Address**: lowercase letters, digits and dashes, for example `acme`. The page will be at `https://<your-address>/status/acme`.
4. Add a **Description** if you like.
5. Set **History**, the number of days of history to show, and decide whether to turn on **Hide response times**.
6. Under **Groups and components**, create groups and add checks to them. For each check, type a display name that customers will see. Use the arrows to reorder.
7. Check the preview on the right. It shows exactly what visitors see.
8. Save.

A new page is **private until you publish it**. Use the publish switch on the page's row to make it public, and the same switch to hide it again. The row also has copy link, open, edit and delete icons. Deleting a page makes its address return a not-found page at once.

Pages also offer feeds: add `/feed.atom` or `/feed.json` to the page address, for example `/status/acme/feed.atom`.

### What the public sees, and what stays private

Only these things leave {{app}}: a display name, a state, uptime numbers and, unless you hide them, the latest response time. The page never shows the URL, host, port, error text, server name or service name of a check.

> **Warning:** Incident and maintenance messages are published exactly as you type them. Write them for the public, and never paste internal details into them.

Unpublished or unknown addresses all answer the same way, so nobody can guess which pages exist. The public page is not behind a sign-in. It is cached for a short time and limited per visitor address.

## What you should see

- A new check starts as **Waiting** and turns **Up** after its first answer.
- After you publish a status page and open its link in a private browser window, you see your groups, their states and the uptime bars without signing in.

## Common problems

- **The check is refused because the address is private.** The control plane can only probe public addresses. Choose **A server** to probe from inside your network.
- **A check flaps between up and down.** Raise **Retries** or **Timeout**, or use **Slow after** instead of a hard failure.
- **The status page shows maintenance and not an outage.** A maintenance window is open for those checks.
- **You cannot publish.** Your role lacks the permission to publish status pages. Ask an admin.
- **The keyword check fails although the page loads.** The keyword may be beyond the first 512 KiB of the response, or its capital letters do not match exactly.
