---

title: Read the audit log
summary: Find out who did what and when, filter and export the record, and check that nobody has tampered with it.
order: 110
tags: [audit, security, history, compliance]
audience: intermediate
---

The audit log is the record of every change made in {{app}}: who signed in, who changed a role, who deployed a service, who revealed a secret. It answers questions like "who deleted this domain?" and "who looked at the backup key?"

Entries are only ever added, and each one carries a fingerprint that depends on the entry before it, so the entries form a chain. The database refuses edits and deletions of these entries. Since this release the fingerprints are keyed: they are computed with a key derived from the server's master key, which is not stored in the database. That means the chain detects accidental or partial edits, and also changes made by someone who can write the database but does not have the master key. It does not protect against someone who has both, and it cannot tell that entries were cut off the end unless you keep the head hash somewhere else (see below). Entries written before the upgrade stay unkeyed up to the switch point.

## What you need

- The owner or admin role. By default, viewers and developers cannot read the audit log.

## Open the log

Open **Audit** in the left menu, under **Observe**. The table has the columns **Time**, **Action**, **Actor** and **Resource**, newest first. Scroll to the bottom and load more entries to go further back.

- **Action** is a short code such as `service.deploy` or `member.role_change`. Some are written as sentences, for example "Account created on first single sign-on", "Single sign-on requirement changed", "Branding changed" or "Control plane update requested".
- **Actor** is the person, API key or the system that did it.
- **Resource** is what was changed, such as a service, a member or a secret.

Click a row to open its details: the **Sequence** number, the actor, the resource, the **IP address**, the **Request** id (with a copy button), the **Hash**, and **Metadata** with extra facts. The request id also appears in the application logs, so you can follow one action through the system.

## Filter the log

Above the table:

- **Search actor or resource**: type part of a name or email.
- **Action**: choose one action, for example `secret.reveal`.
- **Resource**: choose a type of resource, such as service, member or apiKey.
- **Anyone**: choose one person.
- **From date** and **To date**: narrow the period. Dates use your browser's time zone.

If no entry matches, the page says "No entries match these filters". Widen the date range or clear a filter.

## Things worth looking for

- `auth.login_failed`: repeated failures for one account can mean someone is guessing a password.
- `secret.reveal`, `certificate.reveal_key` and `gitProvider.reveal_webhook`: someone looked at something sensitive. Every reveal is written before the value is shown.
- `member.role_change` and `member.remove`: changes to who may do what.
- `platform.backup_download`: someone downloaded a copy of the whole database.
- `database.password_rotate`: someone changed a database's password.
- `database.external_access`: someone opened or closed a database's public port.
- `database.import_start` and `database.import_finish`: data was copied into a database from another server or from a dump file. The entries name the source host and engine, or the dump file with its checksum, and the options chosen, never the source password. See [Move a database to {{app}}](../apps/move-a-database-to-berth.md).
- `database.dump_create`, `database.dump_ready` and `database.dump_delete`: an upload of a database dump was opened, a dump arrived complete, a dump was removed (discarded, expired or imported).
- Entries with the actor type "apiKey": actions done by a key. See [Create and use API keys](api-keys.md).

## Export

Click **Export** and choose **JSON** or **CSV**. The export contains only the rows currently loaded on the page, and the button says how many. If you need a longer period, load more rows first, or use the date filters.

## Verify the chain

Click **Verify chain**. {{app}} recomputes every fingerprint from the first entry to the latest.

- A green message, "Chain intact", with the number of entries re-checked and the start of the latest fingerprint, means no entry was altered or removed in a way the check can see. It also says from which entry the chain is keyed.
- A red message, "Chain broken at entry N", with a reason, means an entry was changed, removed or inserted after it was written, or that the key for it is not available. Keep a copy of the database, find out who had access to it, and restore from a backup you trust.

You can run the same check on the server:

```bash
cd /opt/wcws-control
docker compose exec control-plane wcws audit-verify
```

It prints "audit chain valid" with the number of entries, or reports where the chain breaks and exits with an error. Run it on a schedule and after every restore.

### The head hash

The newest entry's number and fingerprint ("head") can be read from the **Audit** API (`audit.head`, for the organization that runs the instance) or from the `audit-verify` output. Write it down somewhere the database cannot reach, for example a note or a ticket. A later check that finds that entry in place with that fingerprint shows nothing before it was cut back.

## How long entries are kept

For ever, by design. Rows are never deleted, because deleting would break the chain. Expect roughly 1 KB per action, a few megabytes a year for a team. The regular database dump includes the audit log. To keep a separate copy, take a dump, or export rows with `psql`, after verifying the chain first. Do not truncate the table.

## What you should see

- New entries appear as people work, with the right actor and time.
- After **Verify chain**, a green "Chain intact" message.

## Common problems

- **You cannot see Audit in the menu.** Your role lacks the permission to read the audit log.
- **The export has fewer rows than expected.** Only the loaded rows are exported. Load more first.
- **"Verification could not run".** The request failed. Try again, and check the application logs if it keeps failing. See [Troubleshooting](troubleshooting.md).
- **"Chain broken".** Take it seriously. See above.
