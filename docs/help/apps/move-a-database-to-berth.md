---

title: Move a database to {{app}}
summary: Copy the data of a database on another server into a database {{app}} manages, from the running server or from a dump file, check that it all arrived, and know how to go back.
order: 220
tags: [database, import, migrate, postgres, mysql, mongodb, redis]
audience: intermediate
---

You can copy the data of a database that runs somewhere else into a database that {{app}} manages. There are three ways to bring the data:

- **From a running server.** {{app}} connects to the old database and copies it. The old server must be reachable from the server that hosts the target.
- **From a dump file you upload.** You make a dump with the database's own tool and drop the file into {{app}}. Nothing has to be reachable.
- **From a command on the old server.** {{app}} gives you a command that dumps the database and sends the dump straight to {{app}}. The old server only needs to reach {{app}} over HTTPS, as a browser does.

{{app}} never stores the password of the old server.

## What you need

- A managed database to import into. See [Databases](databases.md). Create it first, with the same kind of engine as the source.
- For a running server: its address and a login. The login only needs to read.
- For a dump: the tool that makes it (`pg_dump`, `mysqldump`, `mariadb-dump` or `mongodump`), on the old server or wherever the old database can be reached.
- Two permissions: `database:import` and `service:update`. Owners and admins have both by default.
- The server that hosts the target database must be online, and it must be a Docker server. Kubernetes clusters do not support imports. An import from a dump also needs a current agent on that server. See [Updates and releases](../operate/updates-and-releases.md).

## What can be imported into what

{{app}} moves data between the same kind of database and never guesses.

| Source     | Target           |
| ---------- | ---------------- |
| PostgreSQL | PostgreSQL       |
| MySQL      | MySQL or MariaDB |
| MariaDB    | MariaDB or MySQL |
| MongoDB    | MongoDB          |
| Redis      | Redis            |

Anything else is refused with a reason. A PostgreSQL source with a newer major version than the target is refused too, because a dump of a newer server can use features an older one lacks. Create the target with the newer version instead. For the other engines a newer source only produces a warning.

Redis is imported from a running server only. The other engines can also be filled from a dump file, in these formats:

| Target           | Dump files it takes                                                                |
| ---------------- | ---------------------------------------------------------------------------------- |
| PostgreSQL       | `pg_dump --format=custom`, or plain SQL from `pg_dump`, optionally gzip-compressed |
| MySQL or MariaDB | Plain SQL from `mysqldump` or `mariadb-dump`, optionally gzip-compressed           |
| MongoDB          | A `mongodump --archive` file, with or without `--gzip`                             |

{{app}} tells the format from the content of the file, not from its name. A file can be up to 8 GiB. Compress large dumps: a PostgreSQL custom-format dump is compressed already, and the others take gzip.

## Import from a running server

1. Open the database and choose the **Import data** tab. Keep **From a running server**.
2. Describe the source. Paste a connection URL such as `postgresql://user:password@old-server:5432/shop`, or switch to separate fields. The URL scheme names the engine. With separate fields you can leave the engine on **Detect from the port**.
3. Choose **Test connection**. A short job runs on the target's server and reports the engine it found, the version, the size and the number of tables, collections or keys. It also says whether this source can go into this target.
4. Decide whether to empty the target first. This is off by default. See [Emptying the target first](#emptying-the-target-first).
5. Choose **Start import**. The page shows the status, the time elapsed and the log as it arrives. You can leave the page and come back, or reload it: the import keeps running and the page picks it up again.
6. When it finishes, read the verification table.

## Import from a dump file

Use this when the old server cannot be reached from {{app}}, for example a database that only listens inside another machine or another Docker network.

### Upload a file

1. Make the dump. For PostgreSQL the custom format is the best choice:

   ```bash
   pg_dump --format=custom --no-owner --no-privileges "postgresql://user:password@localhost:5432/shop" > shop.dump
   ```

2. Open the database, choose the **Import data** tab, then **From a dump file**.
3. Drop the file onto the page or choose it. The page shows how much has been sent. The file travels in parts, so a short network break does not start it over.
4. When the upload ends, {{app}} checks what the file is. A file it cannot load into this database is refused with the reason and removed.
5. The page now shows the file, its format, size and checksum. Decide whether to empty the target first, then choose **Start import**.

### Send it from the old server

This skips the file. The dump goes from the dump tool straight to {{app}}.

1. Open the database, choose the **Import data** tab, then **From a dump file**, then **Get the upload command**.
2. The page shows a command that fetches a small upload script, and two commands that dump and send: one for a database you can reach with a connection, one for a database in a Docker container. Copy the first, then the one that fits.
3. On the old server, paste them into a terminal. Replace the words in capitals (`USER`, `PASSWORD`, `HOST`, `DATABASE`, `CONTAINER`) with your own values. For PostgreSQL in a container it looks like this:

   ```bash
   curl -fsSL https://berth.example.com/api/database-dumps/upload.sh -o berth-upload.sh
   docker exec shop-db pg_dump --format=custom --no-owner --no-privileges -U shop shop | BERTH_UPLOAD_TOKEN=... sh berth-upload.sh https://berth.example.com/api/database-dumps/dmp_...
   ```

4. The script prints how many bytes it has sent. The page in {{app}} shows the same number growing. When the script says it is done, the page shows the dump, ready to import.
5. Decide whether to empty the target first, then choose **Start import**.

The token in the command can do one thing: add to the dump of this database. It stops working after 6 hours, or as soon as the upload is complete. It is shown once. If you lose the command, choose **Discard** and get a new one. The script needs `sh`, `curl`, `dd`, `sed` and `mktemp`, which a normal Linux server has.

### What happens to the dump

- A database has one dump at a time. A new upload replaces the one before, and **Discard** removes it.
- The dump is stored on the {{app}} server until the import has loaded it, then removed. If the import fails or you cancel it, the dump stays so you can try again without another upload. A dump nobody imports is removed after 24 hours.
- When the import starts, the server that hosts the database fetches the file, checks it against its checksum and reads it once with the restore tool. Only when that passed is anything in the target changed. A damaged file therefore fails before a safety backup or an emptied target, not after.

## Emptying the target first

By default nothing is removed. If the target already holds a table or key with the same name, the import stops with an error. Switch on **Empty the target first** to start from a clean database:

- PostgreSQL: every schema is dropped and `public` is created again. The dump brings back the others.
- MySQL and MariaDB: the database is dropped and created again.
- MongoDB: the database is dropped.
- Redis: everything is removed. A {{app}} Redis belongs to one service, so this only affects that service.

You must type the name of the target database to confirm. **Back up the target first** is on by default. It writes a dump of the target into a volume on the server before anything is removed, and the target is emptied only after that dump finished. If the dump fails, nothing is emptied. The import page shows the name of the volume and the file. The volume stays until you remove it, for example with a prune of unused volumes. For PostgreSQL the file is a custom-format dump for `pg_restore`, for MySQL and MariaDB a `.sql` file, for MongoDB a compressed archive for `mongorestore`, and for Redis an `.rdb` file.

## Checking the result

When the copy ends, {{app}} compares the source and the target. It counts tables, collections or keys, and for PostgreSQL, MySQL and MariaDB it also counts the rows of each table, up to 200 tables. Rows that differ are highlighted. A table that exists on one side only counts as a difference. A Redis key with an expiry time can legitimately disappear between the two counts.

A dump file has nothing to count on the source side. After an import from a dump the table lists what arrived in the target: each table or collection with its number of rows or documents. Compare it with what you expect from the old database.

A failed comparison does not undo the import. It tells you what to look at.

## Cancel, time limit and restarts

- **Cancel import** stops the copy and removes its container on the server. If the target had been emptied or the copy had started, the target may be partly changed. The import page says so and names the safety backup.
- An import stops by itself after the time you chose, one hour by default and six at most.
- Only one import runs per database at a time.
- If the control plane restarts while an import runs, that import is marked failed with a reason. Run it again. The old password was only kept in memory, so it cannot continue. An uploaded dump is still there.

## Private networks

Importing from an old server on a private network is common, so it is possible, but it is off by default. An owner can allow it under **Settings, Policy**, with **Allow private database import sources**. Even then, cloud metadata and link-local addresses are always refused. The server resolves the host name itself, checks every address it stands for and connects to the address it checked.

## Good to know

- The source login's password is sent to the server for this job only. It is not stored, written to the audit log or shown in the log. With a dump, {{app}} never sees that password at all.
- The audit log records who started and finished an import, the source host, engine and database or the dump file, the options and the counts. It also records when an upload was opened, when a dump arrived and when it was removed. See [Audit log](../operate/audit-log.md).
- MongoDB URLs with `mongodb+srv` are refused, because they look up other host names. Use a plain `mongodb://host:port` URL.
- MySQL and MariaDB dumps include stored routines, triggers and events. The account names they were created for on the old server are removed, so they belong to the target user.
- Between MySQL and MariaDB, features that exist on one side only can fail to load. The verification table shows what did not arrive.
- A plain SQL dump of PostgreSQL names the roles of the old server unless it was made with `--no-owner --no-privileges`. Without those options the import stops at the first role the target does not have. The custom format needs no such care.
- A MongoDB archive is loaded into the target database whatever the database was called on the old server. Dump one database per archive.
- {{app}} does not change the old database in any way.

## If something goes wrong

- **The connection test fails.** The message shows what the client said. Check the host, port, user, password and database, and that the old server accepts connections from the address of your {{app}} server. If it cannot be made reachable, import from a dump file instead.
- **The address is refused.** It is on a private network and the policy does not allow it, or it is a metadata address.
- **A tool stops with a version or extension error.** For example a PostgreSQL extension that the target image does not ship. Install what is missing in the target, or remove it from the source dump.
- **The import ran out of time.** Choose a longer limit, up to six hours.
- **The import stays on "Copying the data" and no new lines appear.** It is waiting for a lock in the target database. The usual cause is an import of the same database that was cancelled or failed a moment ago: the database may not have noticed yet that its tool is gone. {{app}} tells the database to give up on such a connection, within half a minute for PostgreSQL and within five minutes for MySQL and MariaDB, and the import then goes on by itself. If it waits longer than that, something else holds the lock, for example your app in the middle of a change. Stop the app, or cancel the import and try again.
- **The dump file is refused.** The message says what the file is and what to upload instead. Archives such as zip and tar, and compression other than gzip, are not read.
- **The upload script stops with HTTP 401.** The token has expired, or the upload was discarded or completed. Get a new command.
- **The upload stops at a size limit of a proxy.** The script and the browser send the dump in parts of 32 MiB. A proxy in front of {{app}} must allow requests of that size.
- **The page says the agent is too old.** Update the agent on the server that hosts the database, then try again.
