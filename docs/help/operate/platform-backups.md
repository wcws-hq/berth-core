---

title: Back up and restore the control plane
summary: Download or schedule encrypted backups of the control plane database, copy them off the server, and restore them step by step on the same or a new server.
order: 130
tags: [backup, restore, database, disaster recovery]
audience: advanced
---

{{app}} keeps its own state in a database: users, projects, services, settings, the audit log, and the encrypted copies of your secrets. This guide is about backing up that database, which is called a platform backup. It is different from the backups of your apps' databases and volumes, which are covered in [Backups and restore](../apps/backups-and-restore.md) and [Choose where backups are stored](backup-destinations.md).

> **Warning:** A platform backup holds the database only. The master key is **not** in it. Without the master key, no secret in the database can be read. Back the key up separately, and keep it off the server. Read [Why the master key needs its own backup](master-key.md) before you rely on any backup.

## What you need

- The owner role, in the organization that runs this instance (the one created when the instance was set up). Platform backups are owners only. A platform backup holds every organization's data, so on an instance with more than one organization the owner of any other organization sees no platform backup option and is refused with a clear message. On an instance with a single organization nothing changes.
- The `pg_dump` tool inside the control plane. The standard install has it. If you see "Platform backups are not available", it is missing.
- Somewhere safe, away from the control server, to keep the backup files.
- The private part of your organization's backup key (see below), stored safely.

## Backup from the dashboard

1. Open **Settings** and choose the **Web server** tab.
2. Find the **Platform backups** section.
3. Choose how to back up:
   - **Download encrypted backup** streams a backup to your browser straight away.
   - **Back up to the server now** writes one into the backups folder on the control server.

The backup is encrypted with your organization's age key while it is produced, so no readable copy ever exists. The page says which public key it uses ("Encrypted to age1..."). If you have not made a backup before, the key is created on first use. Limits: a backup may be at most 512 MiB and must finish within ten minutes, and you can start three downloads in ten minutes, one at a time. A backup that fails or reaches a limit ends with an error and never looks like a complete file. Every download is recorded in the audit log.

### Schedule backups

In the same section:

1. Type a five-field cron schedule in **Scheduled backups (UTC)**. Cron is the standard way to write times such as "every night at 03:15": `15 3 * * *`. The schedule can run at most once an hour.
2. Set **Keep**: how many backup files to keep. The default is 7.
3. Turn on **Enabled**.
4. Click **Save schedule**.

The page shows the next run and the result of the last one. Scheduled files appear in the list **On this server** with their size and date, and each has a **Delete** button. The file names look like `platform-<organization id>-<UTC time>.dump.age`.

### Copy the files off the server

The scheduled files live in the `data` volume of the control plane, in the folder shown above the list (usually `/data/backups/platform`). A backup that sits on the same disk as the database is not a safe backup. Copy the files elsewhere regularly. For example, from the install directory on the control server:

```bash
cd /opt/wcws-control
sudo docker compose cp control-plane:/data/backups/platform ./platform-backups
```

Then move that folder to another machine or to object storage with a tool you trust.

## Backup from the command line

The install directory contains a script that dumps the database and, optionally, the key:

```bash
cd /opt/wcws-control
sudo ./backup-db.sh --keep 14
```

It writes `wcws-db-<time>.dump` into `/opt/wcws-control/backups` (mode 0700). To encrypt without keeping any plain file, generate an [age](https://age-encryption.org) key pair on a trusted machine (`age-keygen -o backup-key.txt`), put the public key (starting with `age1`) into `/opt/wcws-control/.env` as `WCWS_BACKUP_AGE_RECIPIENT`, and install `age` on the server. Then the script writes `wcws-db-<time>.dump.age` and `wcws-masterkey-<time>.json.age`. Keep `backup-key.txt` offline. Without it, those files cannot be read.

To run it every night, add a line to `/etc/cron.d/wcws-backup` and copy the results off the server:

```text
17 3 * * * root /opt/wcws-control/backup-db.sh --keep 14 >> /var/log/wcws-backup.log 2>&1
```

## Test a restore before you need one

An untested backup is a hope. At least once, restore a recent backup onto a spare machine and run the checks at the end of this guide.

## Restore

Restoring replaces the whole state of the control plane with the contents of the backup. Use a database backup and a master key from the same period, or the newest key file, which also opens older backups.

1. **Get the plain dump.**
   - For a command-line backup encrypted with age, on a machine that has your private key:

     ```bash
     age --decrypt --identity backup-key.txt wcws-db-<time>.dump.age > wcws-db.dump
     age --decrypt --identity backup-key.txt wcws-masterkey-<time>.json.age > master.keys.json
     ```

   - For a backup made in the dashboard, the private key is the one on **Backups**, **Encryption key**, **Reveal private key**. Save that text into a file named `backup-key.txt`, then run `age --decrypt --identity backup-key.txt platform-<id>-<time>.dump.age > wcws-db.dump`.

2. **Stop the control plane.** Postgres keeps running:

   ```bash
   cd /opt/wcws-control
   docker compose stop control-plane
   ```

3. **Recreate the database and load the dump:**

   ```bash
   docker compose exec -T postgres psql --username wcws --dbname postgres \
     --command 'DROP DATABASE IF EXISTS wcws WITH (FORCE)' --command 'CREATE DATABASE wcws OWNER wcws'
   docker compose exec -T postgres pg_restore --username wcws --dbname wcws --no-owner --exit-on-error < wcws-db.dump
   ```

4. **Put the master key back.** Only needed when the data volume is new or the key was lost:

   ```bash
   docker compose run --rm --no-deps --volume "$PWD/master.keys.json:/restore/master.keys.json:ro" \
     --entrypoint sh control-plane -c 'install -d -m 700 /data/keys && install -m 600 /restore/master.keys.json /data/keys/master.keys.json'
   ```

5. **Start and verify:**

   ```bash
   docker compose up -d
   docker compose exec control-plane wcws doctor
   docker compose exec control-plane wcws audit-verify
   shred -u wcws-db.dump master.keys.json
   ```

### Restore onto a brand new server

1. Point your DNS name at the new server first, so the gateway certificate and the address that agents remember keep matching.
2. Install the same release with `install.sh`, as in [Install on a server](../getting-started/install-on-a-server.md). That creates a fresh key.
3. Run steps 2 to 5 above. Step 4 overwrites the fresh key with yours.

Agents reconnect by themselves. Their certificates are signed by a certificate authority that is inside the restored database.

> **Warning:** If the master key is gone for good, there is no way to restore the secrets. Users, projects, services and history come back, but every secret, registry login, Git token, backup destination key, DNS credential and SSO secret has to be entered again, and every agent has to be enrolled again.

## What you should see

- Under **Platform backups**, a file in **On this server** after a run, and "Platform backup downloaded" after a download.
- After a restore, `wcws doctor` reports no failures and `wcws audit-verify` says "audit chain valid".
- You can sign in, and your servers come back **Online** within a minute or so.

## Common problems

- **"Platform backups are not available".** `pg_dump` is missing from the control plane image, or it is older than the database and cannot dump it. Use the official image of your release.
- **The download fails or is cut off.** Backups stop at 512 MiB or ten minutes. Use `backup-db.sh` on the server instead.
- **Three downloads in a row are refused.** There is a limit of three per ten minutes, and one at a time.
- **`pg_restore` stops with an error.** It is run with `--exit-on-error`, so it halts at the first problem. Read the message, fix the cause (often the wrong dump file or a dump from a newer version) and start again from step 3.
- **After a restore, secrets show errors.** The master key does not match the dump. Find the right key file, see [Why the master key needs its own backup](master-key.md).
