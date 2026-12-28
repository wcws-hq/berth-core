---

title: Why the master key needs its own backup
summary: Understand what the master key protects, why a database backup is useless without it, and how to back it up, check it and rotate it.
order: 140
tags: [master key, encryption, backup, secrets]
audience: advanced
---

{{app}} stores many sensitive things: environment secrets, registry and Git logins, backup storage keys, DNS provider credentials, webhook secrets and single sign-on secrets. All of them are encrypted before they are written to the database. The key that opens them is the **master key**.

The master key is deliberately not in the database. That is the point: if someone steals a copy of your database, they get nothing readable.

The same fact has a cost. **The database is useless without the master key, and there is no way to recover a lost one.** There is no recovery code, no reset, and no one we can call for you.

## What happens if the key is lost

- Every stored secret is gone and must be typed in again.
- The private key of the instance's own certificate authority and the key that signs commands to servers are stored encrypted with the master key too. Without it, {{app}} can no longer sign commands or issue certificates. Every server must be enrolled again.
- Your users, projects, services and deployment history are not lost. They are not encrypted with the master key.

So a database backup without its key file is not a backup of your installation. It is only part of one.

## Where the key is

On the control server, inside the `data` volume of the control plane, at `/data/keys/master.keys.json` (mode 0600). A second file, `auth.secret`, holds the session secret in the same folder. The key file holds every key version ever used. This is why a copy of it also opens older database backups.

If your installation takes the key from the environment (`WCWS_SECRET_KEY`) or from a secret manager instead, the key lives there, and you back it up there.

## How to back it up

Keep the key copy somewhere different from your database dumps. If both live in the same place, anyone who finds that place has both halves.

**Option 1: the backup script, with encryption (recommended).**

1. On a trusted machine, make an age key pair: `age-keygen -o backup-key.txt`. [age](https://age-encryption.org) is a small, open-source encryption tool. Keep `backup-key.txt` offline, for example in a password manager and on an encrypted USB stick.
2. Put the public key (the line starting with `age1`) into `/opt/wcws-control/.env` as `WCWS_BACKUP_AGE_RECIPIENT`. Install `age` on the control server.
3. Run `sudo ./backup-db.sh` in `/opt/wcws-control`. It writes an encrypted database dump and an encrypted copy of the key: `wcws-masterkey-<time>.json.age`. No plain copy is kept.
4. Move both files off the server.

**Option 2: a plain copy, moved away at once.**

```bash
cd /opt/wcws-control
sudo ./backup-db.sh --plain-key
```

This also writes the key in plain text next to the dump (mode 600). Move it off the server immediately and delete the local copy.

**Also keep the organization backup key.** Backups of your apps' databases and volumes, and platform backups made in the dashboard, are encrypted to your organization's age key. Its private half is shown under **Backups**, **Encryption key**, **Reveal private key**. The private key itself is stored in the database under the master key. If you lose the server and the master key, you also lose access to that private key, and with it your encrypted app backups. Copy it to your password manager now. Every reveal is recorded in the audit log.

Tell a second person where the copies are kept.

## Check that the key works

On the control server:

```bash
cd /opt/wcws-control
docker compose exec control-plane wcws doctor
```

It checks the database, the migrations, the permissions of the key file and the key ring.

## Rotate the key

Rotating replaces the key used for new encryption and re-encrypts everything stored. Do it after you suspect the key leaked, or as a routine.

```bash
cd /opt/wcws-control
sudo ./backup-db.sh --plain-key                      # fresh backup first; move the key copy off the server
docker compose exec control-plane wcws rotate-keys   # adds key version N+1 and re-encrypts every secret column
docker compose restart control-plane                 # so new values use the new key
sudo ./backup-db.sh --plain-key                      # the key file changed: back it up again, off the server
```

The old key versions stay in the file, so older dumps still open. Never delete earlier entries, and keep every key file copy for as long as the dumps it opens. The re-encryption happens in one transaction, so a failure rolls it all back and you can run it again. Rotation is recorded in the audit log.

Rotation works only when the key comes from the key file. If `WCWS_SECRET_KEY` is set, the command refuses, and you rotate in your secret manager.

## A stronger option

A key file on the same disk protects you against a stolen database. It does not protect you against someone with root access to the control server. If that matters to you, keep the key in a key management service, or in `WCWS_SECRET_KEY` fed from a secret manager.

## What you should see

- At least one copy of `master.keys.json` (or its `.age` version) outside the control server, and a note of where the age private key is.
- `wcws doctor` without failures.

## Common problems

- **You cannot find the key.** Look for the offline copy, the `wcws-masterkey-*.json(.age)` files from `backup-db.sh`, or a `WCWS_SECRET_KEY` value in your password manager. If it is truly gone, the encrypted values are unrecoverable. See the section "Lost master key" in [Troubleshooting](troubleshooting.md).
- **`rotate-keys` refuses.** The key comes from the environment. Rotate it in your secret manager.
- **The API refuses to start and mentions key permissions.** In production, the key folder and files must not be readable by group or others. Fix the permissions on the files and try again.
