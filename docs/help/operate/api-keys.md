---

title: Create and use API keys
summary: Make an API key for automation such as a CI pipeline, give it only the permissions it needs, and revoke it when it is no longer wanted.
order: 100
tags: [api, keys, automation, ci]
audience: advanced
---

An API key is a long secret string that lets a program act in {{app}} without a person signing in. A typical use is a CI pipeline that triggers a deployment after your tests pass.

A key acts as the person who created it, inside one organization, and with only the permissions you tick when you create it. It can never do more than its creator could.

## What you need

- Permission to create API keys.
- A clear idea of what the program has to do, so you can tick the smallest set of permissions.
- A safe place to store the key, such as the secret store of your CI system.

## Create a key

1. Open **Settings** and choose the **API keys** tab.
2. Click **New key**.
3. Type a **Name**, for example `ci-deployer`. Use a name that says what the key is for.
4. Choose **Expires**: 30 days, 90 days, 180 days or 1 year.
5. Under **Permissions**, tick what the key may do. Three shortcuts help: **Read only** ticks every read permission you hold, **All of mine** ticks everything you can do, and **Clear** unticks all. Pick at least one.
6. Click **Create key**.

The next screen is titled "Your new API key". It shows the key once. Copy it now and store it. It cannot be shown again. If you lose it, revoke it and create a new one. The window cannot be closed by clicking outside it, so you do not lose the key by accident.

> **Tip:** A deployment pipeline usually needs very little: the permission to deploy a service and to read deployments. Start from **Clear** and tick only those.

## Use a key

Keys start with `wcws_`. Send the key in one of two request headers:

```text
x-api-key: wcws_xxxxxxxxxxxxxxxxxxxxxxxx
```

or

```text
Authorization: Bearer wcws_xxxxxxxxxxxxxxxxxxxxxxxx
```

For example, to list your servers from a terminal:

```bash
curl -H "x-api-key: $WCWS_API_KEY" \
  'https://control.example.com/api/trpc/node.list?input=%7B%22limit%22%3A10%7D'
```

### What the API is, honestly

The interface behind the dashboard is a tRPC API, served under `/api/trpc/`. Each action has a name such as `node.list`. It is the same interface the dashboard itself uses. There is no separate published REST reference and no promise that these names stay stable between versions, so pin your automation to a known version of {{app}} and test it after every update.

The `wcws` command on the control server is a different tool. It is for the person who runs the server (`doctor`, `setup-token`, `audit-verify`, `rotate-keys`, `enroll-token`) and works on the server's own files and database. It does not use API keys.

## The key list

The table shows each key's **Name**, the permissions it holds, when it **Expires**, and when it was **Last used**. Use it to find keys that nobody uses.

## Revoke a key

Click the revoke icon on the key's row and confirm. Anything that uses the key stops working immediately. This cannot be undone.

Keys also stop working when the person who created them leaves the organization.

## Keep keys safe

- Never put a key in a repository, a chat message or a ticket. Use your CI system's secret storage.
- Give each program its own key, so you can revoke one without breaking others.
- Choose the shortest expiry that is practical, and put the expiry date in a calendar.
- Review the list now and then and revoke what is unused.
- Actions by a key are written to the audit log with the actor type "apiKey". See [Read the audit log](audit-log.md).

## What you should see

- The new key in the table with its permissions and expiry.
- The **Last used** column filled in after the first request.
- Requests that need a permission the key lacks are refused with a permission error.

## Common problems

- **The key is refused.** Check that it is complete (it begins with `wcws_`), has not expired or been revoked, and that its creator is still a member.
- **One action is refused with a permission error.** The key lacks that permission. Create a new key that has it. The key list offers no way to add permissions to an existing key.
- **Too many requests.** The API is rate limited. Slow your program down and retry later.
- **You cannot see the API keys tab.** Your role lacks the permission to read API keys.
