---

title: Backups and restore
summary: Back up databases and volumes to a folder or S3 storage on a schedule, and restore one when something goes wrong.
order: 230
tags: [backup, restore, database, volume, s3]
audience: beginner
---

A backup is a copy of your data, kept somewhere else, that you can bring back after a mistake or a failure. {{app}} can back up databases (as a dump of the data) and volumes (the files of a service's persistent disk). Every backup is encrypted on the server before it is stored, so a stolen backup file is useless without your key.

## What you need

- A database or a service with a volume. See [Databases](./databases.md) and [Volumes](./volumes.md).
- A place to store backups, called a destination. This guide creates one.
- Permission to run backups (`backup:run`) and to restore.

## Step 1: Add a destination

1. In the left menu, under **Infrastructure**, click **Backups**, then the **Destinations** tab.
2. Click **Add destination**.
3. Enter a **Name**, for example `Nightly offsite`.
4. Choose a **Type**:
   - **S3-compatible storage**: AWS S3, MinIO, Cloudflare R2, Backblaze B2 or Wasabi. Enter the **Bucket** (for example `acme-backups`), the **Region** (for example `us-east-1`), an optional **Endpoint** (leave empty for AWS, or enter something like `https://minio.internal:9000`), an optional **Prefix** (for example `berth/prod`), the **Access key id** and the **Secret access key**.
   - **Local folder on the node**: a folder inside the server's own backup directory, for example `nightly/postgres`. It is created on first use.
5. Click **Add destination**.
6. On the row, click **Test**. {{app}} writes, reads and deletes a small file and reports "Write, read and delete worked".

> **Warning:** A local folder lives on the same server as your data. If that server is lost, the backups are lost with it. Use S3-compatible storage for anything important.

The credentials are stored encrypted and are never shown again.

## Step 2: Back up now

1. On the **Backups** page, click **Back up now**. You can also do this from a database's **Backups** tab, or from the **Backups** tab of a service.
2. Under **Back up**, choose **Database** or **Volume**.
3. Pick the database, or the service and its volume.
4. Pick the **Destination**.
5. Click **Start backup**.

The run appears in the **Backups** tab with its status, destination, start time, size and duration.

## Step 3: Schedule it

1. Open the **Schedules** tab of the Backups page, and click **New schedule**. (The dialog is called **Schedule backups**.)
2. Choose what to back up and the **Destination**. There is one schedule per database or volume and destination. Saving an existing pair changes it.
3. Set the timing. The default is every day at 02:30 UTC. All times are UTC.
4. Set retention:
   - **Keep the last**: number of backups to keep, 1 to 365. The default is 7.
   - **Delete older than**: days, optional, 1 to 3650. The newest backup is always kept.
5. Leave **Enabled** on and save.

Old backups are pruned by these rules after each run.

## Step 4: Keep the encryption key safe

Open the **Encryption key** tab. {{app}} creates one key for your organization when the first backup runs, and every backup is encrypted to it. You see the **Public key**. The **Private key** can be revealed with **Reveal private key**, which needs the `secret:reveal` permission and is audited.

> **Warning:** Without the private key a backup cannot be restored. Reveal it once and keep a copy somewhere safe, away from the server, such as a password manager.

## Restore a database

This example restores `storefront-db` from last night's backup.

1. In the left menu, click **Databases**, and open `storefront-db`.
2. Click the **Backups** tab.
3. Find the backup in the list. Check its start time and size.
4. On its row, click the **Restore** icon. Its label reads "Restore ... from this backup".
5. A dialog warns "This overwrites the live database." Everything written after that backup is lost, and connected services may see errors while the data is replaced. It asks you to type the service name `storefront-db` to confirm.
6. Click **Replace data and restore**.

A banner appears, **Restoring data**, and a message says **Restore started**. When it ends, the banner says **Restore finished** or **Restore failed**.

> **Tip:** If you may still need today's data, click **Back up now** first.

## Restore a volume

1. Stop the service first, from its page. Stopping keeps the volume and your settings.
2. Open the service, click the **Backups** tab, and pick a backup of the volume.
3. On its row, click the **Restore** icon.
4. Confirm with **Overwrite volume and restore**. If the service is stopped you do not need to type its name. If it runs, you must type the name, and the files change under it.
5. Start the service again.

The volume's files are replaced by the ones in the backup. Files written after the backup are lost, and files that are not in the backup are removed.

## What you should see

- A backup run listed as succeeded with a size.
- After a restore, your data is back as it was at the time of the backup. Check with your app, or from the **Terminal** tab.
- The **Last good backup** line on a database's **Overview** tab shows the latest successful backup.

## Limits to know

- **Redis** cannot be backed up from {{app}}. It uses its own snapshots.
- A backup of a running volume is crash consistent only, like pulling the power cord on a computer. Stop the service first if the data must be perfectly consistent. Database backups are dumps.
- A volume backup fails if the volume holds device files, pipes (FIFOs) or files with setuid or setgid bits, because a restore would refuse them.
- A volume restore on Docker needs free disk space for a second copy of the volume. It restores into a scratch volume and swaps it in. If the swap itself fails, the error says the volume may be incomplete, and the backup is your way back.
- On Kubernetes, a volume restore writes in place over existing files, and needs a running pod. Take a backup first.
- A backup and a restore of the same volume cannot overlap.
- A destination cannot be deleted while schedules write to it. Stored backups in it can no longer be restored once it is gone.
- Test your restore before you need it, for example into a copy of the service.

## Common problems

- **Test says it cannot write.** Check the credentials, the bucket name, the region and the endpoint.
- **"Add a destination first".** The backup screens ask for a destination before anything can run.
- **The restore dialog will not accept my confirmation.** Type the service name exactly as shown.
- **A volume restore is refused while the service runs.** Stop the service, or type its name to restore while it runs.
