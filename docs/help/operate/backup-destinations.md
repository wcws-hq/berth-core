---

title: Choose where backups are stored
summary: Add a backup destination (a folder on a server or S3-compatible storage), test it, and keep the encryption key that opens your backups.
order: 50
tags: [backup, s3, destination, encryption]
audience: intermediate
---

A backup destination is the place where {{app}} puts backups of your databases and volumes. You add a destination once, then point backup schedules at it. This guide covers the destination itself and the encryption key. How to run and restore a backup is in [Backups and restore](../apps/backups-and-restore.md).

There are two kinds of destination:

- **Local folder on the node**: a folder on the server that runs the database or volume. Easy to set up, but it shares the fate of that server. If the machine dies, the backups die with it.
- **S3-compatible storage**: a bucket at AWS S3, MinIO, Cloudflare R2, Backblaze B2, Wasabi or similar. This is the safer choice because the backups live somewhere else.

> **Note:** These backups cover databases and volumes of the apps you run. The backup of {{app}} itself is a different thing. See [Back up {{app}} itself](platform-backups.md).

## What you need

- At least one connected server. See [Add and manage a Docker server](docker-servers.md).
- For S3 storage: a bucket, its region, and an access key and secret that may write to it. A key limited to that one bucket is best.
- Permission to create backup destinations (owners and admins have it).

## Add a destination

1. Open **Backups** in the left menu.
2. Open the **Destinations** tab.
3. Click **Add destination**.
4. Type a **Name**, for example `Nightly offsite`.
5. Choose a **Type**.

For **Local folder on the node**, fill in **Folder**: a folder inside the node's backup directory, for example `nightly/postgres`. It is created the first time it is used.

For **S3-compatible storage**, fill in:

- **Bucket**: for example `acme-backups`.
- **Region**: for example `us-east-1`.
- **Endpoint**: leave it empty for AWS S3. Set it for MinIO, R2, Backblaze or Wasabi, for example `https://minio.internal:9000`.
- **Prefix**: optional folder inside the bucket, for example `berth/prod`.
- **Access key id** and **Secret access key**.

Click **Add destination**. The credentials are encrypted when stored and are never shown again. To change them later, edit the destination and enter new values. Leaving them empty keeps the stored ones.

## Test the destination

Click **Test** on the destination's row. {{app}} asks a server to write a small test object. While it runs the row says "Writing a test object...". The result is shown in the **Test** column with the name of the server that ran it. Hover over a failure to read the reason. Destinations that were never tested show **Not tested**.

Always test before you rely on a schedule.

## The encryption key

Every backup is encrypted on the server before it leaves it. A stolen bucket therefore reveals nothing. The key belongs to your organization and is created automatically when the first backup runs.

1. Open **Backups**, then the **Encryption key** tab.
2. The **Public key** is shown with a copy button. It starts with `age1`. It only locks backups.
3. The **Private key** opens them. Click **Reveal private key** to see it. It hides again after 30 seconds, and every reveal is written to the audit log. You need the permission to reveal secrets (owners have it).

> **Warning:** Anyone who holds the private key can read every backup of your organization. Without it, a backup cannot be restored. Copy it to a password manager or another safe place that is not the same server.

The private key lets you restore a backup without {{app}}, using the open-source tool [age](https://age-encryption.org). That matters if the control server is ever lost.

## Delete a destination

Click the delete icon on its row. A destination that a schedule still writes to blocks the deletion. Stored backups block it too unless you confirm in the dialog. Once the destination is gone, its stored backups can no longer be restored from {{app}}.

## What you should see

- The destination in the list with its name, type and location.
- A green result in the **Test** column after you press **Test**.
- On the **Encryption key** tab, a public key and a **Reveal private key** button (after the first backup).

## Common problems

- **The test fails for S3.** Check the endpoint address, the region, and that the key may write to the bucket. For MinIO, R2, Backblaze and Wasabi the endpoint has to be filled in.
- **"No key yet" on the Encryption key tab.** The key is created when the first backup runs. Run a backup, then look again.
- **You cannot delete a destination.** A schedule or stored backups still use it. Remove or redirect the schedule first.
- **You cannot reveal the private key.** The role you have lacks the permission to reveal secrets. Ask an owner.
