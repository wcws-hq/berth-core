# Changelog

All notable changes to Berth (formerly WCWS Control) are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). The version lives in one place, the root
`package.json`; the API (`system.version`), the web UI sidebar, the agent hello, the release
scripts and the image label all read it from there.

To release: move the items under "Unreleased" to a new version heading, set the same version in
the root `package.json` (and in every workspace `package.json`, which `pnpm invariants` checks),
run `scripts/package.sh`.

## [Unreleased]

## [0.9.6]

### Licensing

- Berth core is now licensed under Apache-2.0. You can modify, redistribute and host it commercially. Earlier releases keep their original terms. On upgrade, review and accept the new licence once. Third-party components retain their own licences.

### Fixed

- **An import stayed on "Copying the data" until it ran out of time, after an earlier import of the same database had failed or was cancelled.** When an import job is killed, its connection to the database is not always closed properly. The database then kept the dead session, with its unfinished transaction and its locks, for two hours (PostgreSQL) or eight (MySQL, MariaDB), and the next import waited on it. Every session an import opens on the Berth database now asks the database to give up on a silent connection: PostgreSQL ends it within half a minute, MySQL and MariaDB within five minutes. The next import then goes on by itself. The safety backup of a MySQL 8.0 or MariaDB target is not covered, because their dump tools cannot set this.

### Changed

- A server with an open terminal now counts as busy for an agent update, automatic or with **Update agent**. In 0.9.5 the agent restart closed the terminal and could end what was running in it.

## [0.9.5]

### Fixed

- **A database import failed with "The node disconnected (closed (1008))", after the target had been emptied.** A restore tool that printed a few hundred lines at once (for example `pg_restore` on a dump with many views) made the control plane close the server's connection for sending "too many messages per second". Every command running on that server failed with it, the import among them. A server that sends faster than the limit is now read more slowly instead and keeps its connection. The limit itself is ten times higher. The same fault could end a build that printed many lines at once.
- The agent now sends the output of a build, a release command and an import at a steady pace, and when a tool prints more than can be sent it keeps the newest lines.
- The log of an import with a very long output now keeps the first 5000 lines and the last 200, with one line in between that says how many were left out. Before, the end of the output was cut, which is where a failing tool says why.

### Added

- **Servers update their agent by themselves after Berth is updated.** About two minutes after the control plane is back on a new version, each server moves to the matching agent: one server at a time, the next one only after the last one reported the new version, and never while a deployment, a database import or another command runs on it. A server that does not take the update keeps its old agent, shows **Agent update failed** with the reason, stops the rollout for the others and sends the new notification **Agent update failed** once. The switch is **Update servers automatically** under **Settings**, **Updates**. It is on by default, also on installations that are updated to this version.
- **Update agent** now refuses a server that is busy and says what is running on it. While an agent restarts for an update, new work for that server is refused for those seconds with a clear message instead of being cut off half way.

### Changed

- A server whose agent update did not arrive shows **Agent update failed** instead of going back to **Agent update available**. The **Update agent** button stays.

## [0.9.4]

### Fixed

- **Updating from the control plane failed on a server that also runs apps, and rolled back.** The update to 0.9.3 stopped with "could not place the control plane route file for single-server mode" and put 0.9.2 back. The host updater runs with everything outside the install directory read-only, and the route file belongs in the local agent's directory, so the write was refused ("Read-only file system"). The updater now places the file through a short-lived container that has no network and no access except that one file and that one directory, and only when a direct write is refused. This works on installations that keep the older updater unit, so the update from the control plane works without any step on the server.
- The updater units now list the agent's data directory as writable, so a new installation or a reinstall writes the file directly.

Servers that did not run apps were not affected. 0.9.3 is withdrawn for servers that run apps: update to 0.9.4.

## [0.9.3]

### Added

- **Import a database from a dump file.** The **Import data** tab of a database now has **From a dump file** next to the connection to a running server, for an old database that Berth cannot reach. Drop a dump onto the page, or choose **Get the upload command** and run the command it shows on the old server: it dumps the database and sends the dump straight to Berth, with no file in between and no port to open. PostgreSQL takes a `pg_dump` custom-format file or plain SQL, MySQL and MariaDB take plain SQL, MongoDB takes a `mongodump` archive, gzip-compressed or not, up to 8 GiB. Redis is still imported from a running server only.
- **A dump travels in parts.** The browser and the upload script send it in parts of 32 MiB and continue where they stopped, so a proxy that caps the size of one request and a short network break are no obstacle. The command carries a token that can only add to the dump of that one database, is shown once, is stored only as a hash, and stops working after 6 hours or when the upload is complete.
- **A dump is checked before anything is changed.** Berth tells the format from the content of the file and refuses one the database cannot be filled from, with the reason. When the import starts, the database's server fetches the file over its encrypted channel with a grant bound to that server, checks it against its checksum and reads it once with the restore tool. Only then do the safety backup, the emptying of the target and the load run. After the load the page lists what arrived: each table or collection with its count.
- One dump per database is kept on the Berth server until its import succeeded, 24 hours at most. A failed or cancelled import keeps the dump, so it can be tried again without another upload. The audit log records `database.dump_create`, `database.dump_ready` and `database.dump_delete`.
- Docs: the guide "Move a database to Berth" describes the three ways to bring the data, the formats, the upload command and what to check afterwards.

### Fixed

- **MySQL and MariaDB imports: "Empty the target first" failed and the row counts were missing.** The job put the database and table names between backticks inside a quoted shell string, where the shell ran them as commands. The wipe ended with an SQL syntax error before anything was dropped, and the verification counted tables but not their rows. The names are now quoted for MySQL only.
- **MySQL imports failed to log in to a database nothing had connected to yet** ("Authentication requires secure connection"). A new MySQL 8 database refuses a plain connection from its own user until that user has logged in once another way. The import job may now ask the server for its public key, which is what that first login needs.

### Changed

- Agents report a new capability, `dumpImport`. A server whose agent is older says so when you choose **From a dump file**: update the agent first. Imports from a running server work with older agents as before.

## [0.9.2]

### Changed

- **Automatic DNS record creation is now off by default.** 0.9.0 and 0.9.1 turned **Set DNS records automatically** on for every install, so any install that saved a DNS provider token would have started writing missing `A` records without being asked. It is now off until an admin turns it on under **Settings**, then **Policy**. Nothing else changes: **Validate DNS** still shows the exact record to create or change, and the **Fix DNS** button works whether the setting is on or off, so a single click still sets the record. An install that saved the setting as on, or off, keeps it. The guides, the Policy page text and the threat model say the same.

## [0.9.1]

### Fixed

- **"This page crashed: Failed to fetch dynamically imported module" after leaving Berth open across an upgrade.** Each build gives its page files new names, so a tab opened before an upgrade asked for files that no longer existed (HTTP 404) the next time you opened a page, and showed a crash screen until you reloaded. The tab now notices this, reloads once by itself and shows "Berth was updated. Loading the new version." If it fails again within 30 seconds it stops (so a file that is really missing cannot cause a reload loop) and the screen says the tab is on an older version instead of saying the page crashed. Other errors keep the crash screen and never reload.

## [0.9.0]

### Added

- **Automatic DNS records through your Cloudflare token.** A token saved under **Settings**, **DNS providers** is now also used to set the DNS records of your domains. When a service is saved or deployed with a domain that has no record, Berth creates the `A` record that points at the service's server. When a record exists but points elsewhere, Berth never changes it by itself: **Validate DNS** shows the exact change and a **Fix DNS with** button that makes it and then checks again. Only `A` records are created or changed, only for hosts of your services, nothing is ever deleted, and a record of another type is left alone. The domain row says when a record was created, or why Berth could not, and the save is never blocked. New setting `autoDnsRecords` (**Settings**, **Policy**, **Set DNS records automatically**, on by default) turns the automatic creation off. New API: `service.fixDomainDns`; `service.checkDomain` returns a `fix` and `service.create` and `service.update` return `dnsNotes`. Cloudflare only for now: Route 53, DigitalOcean and Hetzner tokens are still used for certificates only.
- **A single-server install refuses DNS challenges and wildcard certificates.** Apps that share the proxy with Berth cannot be given DNS credentials, so a DNS provider or a wildcard domain on such a service is refused with a clear message instead of failing at deploy time.
- **A note under the DNS provider picker.** The domain form now says to leave the picker on **None** for a normal domain, including one behind the Cloudflare proxy, and that a provider there is only for wildcard certificates or a server that cannot open port 80.
- **www redirect is suggested for a bare domain.** Typing a bare domain such as `example.com` turns the www redirect on as **www to bare domain** when it was off, never overriding a choice you made, and the form says that `www` needs its own DNS record, which Berth can set. With the redirect on, **Validate DNS** also checks the `www` name.
- Docs: the Cloudflare and domains guides now describe automatic DNS records, **Fix DNS**, the normal Cloudflare proxy setup and the single-server limit.

## [0.8.2]

### Added

- **List or grid for the apps and databases of an environment.** On a wide screen a **Layout** switch above the two groups changes the table into a grid of cards (two to three to a row) showing the same name, status, address and server, with the same actions menu. The choice is remembered in the browser. A narrow screen always shows one card per row, as before.

## [0.8.1]

### Fixed

- **A vulnerability scan failed with "permission denied" on a real server.** The scan exports the running image to a file and hands it to the scanner. The agent runs with a private umask, so that file was readable only by the agent, and the scanner container (which has every capability dropped) could not open it. The file is now given to the scanner owned by root and readable by all, as the build context already was. The scan tests now check the owner and mode of the archive the scanner receives. Found on the first live scan, before 0.8.0 was made the latest release.

## [0.8.0]

### Added

- **Vulnerability scan of a service's image.** The Overview tab of a service and of a database has a **Security** panel. **Scan now** runs Trivy on the server that holds the image and lists the known issues in the packages inside it: counts per severity (critical, high, medium, low) with how many have a published fix, and a table of the 200 most severe findings that can be filtered by severity, by fixable only and by a search on the id or package. A critical or high issue with a fix shows a quiet **Fix available** badge in the lists and on the detail pages. A scan from before the last deployment says so and shows no badge. Scans need the permission to update the service. Nothing is sent anywhere: the scan runs on your own server from the image already there. A scan is not a guarantee, it does not look at your own code and it cannot find unknown problems.
- **Weekly scan setting.** **Settings**, **Policy**, **Scan images for vulnerabilities** scans the image of each running service once a week. It is off by default, because the scanner image is about 264 MB and its database cache about 1.7 GB on each server, downloaded on the first scan. New setting `autoScanImages`. New agent capability: agents older than this release show "This server's agent is too old to scan images".
- Docs: a "Scan the image for vulnerabilities" section in the guides on deploying from an image, on databases and on the deployment policy.

## [0.7.0]

### Added

- **Image update checks for services and databases.** A service that runs a prebuilt image and every managed database (Postgres, MySQL and the others) now tells you when the registry serves a different image for the same tag. The check compares image digests, so a tag the publisher rebuilt, for example to patch the base system, is found even when its name did not change. The service and database lists and detail pages show a quiet **Update available** badge, and the Overview tab has a row with **Check for updates**, when it was last checked and a **Release notes** link for images on ghcr.io or Docker Hub that carry a GitHub source label. Berth checks once a day; **Settings**, **Policy**, **Check for image updates** turns the daily check off (new setting `autoCheckImageUpdates`, on by default). A check never pulls anything.
- **Update now.** After a confirmation, **Update now** redeploys the service, which pulls the tag again. For a database the confirmation says that it restarts, that it only updates within the same tag and never moves to a new major version, and asks for a recent backup first. It needs the permission to deploy.
- **New agent capability.** The check runs on the server's agent, so agents older than this release show "This server's agent is too old to check for image updates" until they are updated.
- Docs: a "Check for image updates" section in the guides on deploying from an image and on databases, and a line in the deployment policy guide.
- **Memory warnings.** Each service in the Monitoring table now shows how much of its own memory limit it uses ("498 MiB of 512 MiB") and gets a **near limit** badge, and a note above the table, from 90 percent. A server's Overview tab has **Memory promised to services**: the memory limits of everything running on it added up against the memory the server has, yellow from 75 percent and red when more is promised than exists (limits are ceilings, not reservations, so this is allowed, but a busy moment can then make the server stop something). A service that sleeps counts as the replicas it wakes to. `metrics.node.capacity` is the new query behind it.
- **Secret-looking variables are hidden.** In the Environment tab, a plain variable whose name looks like a credential (`DB_PASSWORD`, `JWT_SECRET`, `GITHUB_TOKEN`, `STRIPE_API_KEY`, anything ending in `_KEY`, `SENTRY_DSN`) now shows its value as dots with a **Show** button, and a note suggests binding a secret instead. Names meant for the browser (`NEXT_PUBLIC_*`) stay readable unless they say private. This protects the screen only; it does not change how the variable is stored.

## [0.6.2]

### Fixed

- **A new MySQL database ran at its memory limit.** Every size preset was the same for every engine (Small is 512 MiB), but MySQL 8.4 uses about 430 to 500 MiB with its defaults before it serves a query, so a Small MySQL sat at 497 of 512 MiB and was one busy moment from being killed by the server. MySQL and MongoDB now get at least 1 GiB, whatever the size; Postgres, MariaDB and Redis stay at the preset. A larger size is never lowered and a memory figure you type is used as it is. The size cards show the memory the database will really get. Databases you already created keep their memory; raise it under Advanced and redeploy if one runs close to its limit. The databases guide now explains what the memory limit means and what happens when a database goes over it.

## [0.6.1]

### Fixed

- **A single-server install could not build from git.** The node agent made by `berth apps enable` or the installer was enrolled without image builds, so the first deploy from a repository failed with "No online node with the build capability is available" (a prebuilt image still deployed). Builds are now on for the local node whenever git is present; the installer installs git through apt when it is missing and otherwise says how to fix it. A node made by 0.6.0 is repaired by running `sudo berth apps enable` again (or the installer again): it switches builds on in the node's identity file, restarts the agent and says so. The repair also runs when the agent is already installed, which the first version of this fix missed.
- **A build of a current Next.js app was killed with SIGKILL partway through `next build`.** Builds had a fixed 2 GiB memory limit, which the kernel enforced by killing the build. The default now scales with the server: 40 percent of its RAM, never below 2 GiB and never above 6 GiB (8 GiB RAM gets about 3.2 GiB, 16 GiB or more gets 6 GiB). `WCWS_BUILD_MEMORY_MIB` still overrides it.
- A harmless `/opt/wcws-agent/VERSION: No such file or directory` line printed during the first single-server install is gone.

## [0.6.0]

### Added

- **Single-server mode: one machine runs the control plane and your apps, like Dokploy.** The installer asks "Run your apps on this server too?" (default yes at a terminal when ports 80 and 443 are free; `--with-apps` and `--no-apps` decide without a terminal; with no terminal and no flag nothing changes). With yes it installs the node agent on the same machine from the signed release, enrolls it with a single-use token made inside the control plane container (`wcws enroll-local`, audited, never printed to a terminal), waits until the node is online and its edge is ready, and finishes with "deploy right away". The control plane's Traefik is the only proxy on the machine: it serves the UI and your apps. Servers and Clusters tags the node **This server**; the Add server dialog says that most installs need no extra server. More servers are an optional second step, as before.
- `berth apps enable|disable|status`. `enable` switches an existing control-only install over (writes `WCWS_SINGLE_SERVER=1`, merges `compose.single-server.yaml`, restarts Traefik and the control plane, enrolls and installs the local agent) and is safe to run again. `disable` reverses it and refuses while services run on this server's node unless `--force`. `berth uninstall` refuses while the mode is on unless `--purge` (which also removes the node agent).
- Agent external edge mode: `WCWS_EDGE_EXTERNAL_CONTAINER` (written into the agent unit by `install-agent.sh --external-edge`) makes the agent use an existing proxy container instead of creating `wcws-edge-proxy`. The agent writes its route files with the prefix `wcws-app-` into a directory shared with the control plane's own route file and never touches that file; it keeps the proxy's environment networks attached (a recreated proxy is noticed within about 20 seconds). `WCWS_EDGE_BIND` cannot be combined with it.
- The control plane's own host name is reserved in this mode: the API refuses a service domain or redirect source equal to it (`DOMAIN_RESERVED`, `REDIRECT_HOST_RESERVED`), the agent refuses it too, and the UI routers have priorities no app route can reach.
- CLI: `wcws enroll-local`, `wcws local-node-status`, `wcws remove-local-node`. API: node DTOs carry `local`. `wcws-updater fetch-agent` downloads and verifies the agent package of the installed version through the signed manifest chain.

### Upgrade notes

- **Existing installs are unaffected.** Nothing turns on by itself: single-server mode exists only when `.env` says `WCWS_SINGLE_SERVER=1`, which only the installer or `berth apps enable` writes. Two-server installs keep the same compose file, agent unit and edge proxy. Upgrading ships two extra files (`compose.single-server.yaml`, `traefik/dynamic.single-server.yml`) that stay unused.
- **To switch an existing control-only install over:** create the owner account if you have not, then run `sudo berth apps enable`. The web UI restarts for a few seconds.
- **Limits of single-server mode:** DNS-01 and wildcard certificates are not available (they need credentials on a proxy the agent does not own); use an extra server for those. The UI's own requests are not in the apps' request log.
- **Rolling back below 0.6.0:** run `sudo berth apps disable` first. Older releases know nothing of the shared proxy.
- Agents older than this release keep working against this control plane.

## [0.5.8]

### Changed

- **Clear logs now clears for good, for everyone.** The Clear button of the log viewer only emptied the page, so a reload or a filter change brought the old lines back. It is now **Clear logs**: after a confirmation ("Clear the logs for everyone? Older lines are hidden from this view and from other people. The raw container log is not deleted until the container is replaced.") the time of the clear is stored for the service, or for the container you picked, and the viewer only asks the server for lines newer than it. A line under the filters says "Logs before 9:41 AM were cleared by <name>" with a **Show cleared logs** switch that brings them back for your view only. People without `service:update` see that line but not the button. Copy and Download follow what is on screen. The raw Docker log file is not erased (the agent may not rewrite it); it goes when the container is replaced.

### Added

- API: `service.clearLogs` (needs `service:update` and `logs:read`, rate limited, audited as `service.logs_clear` with the service and container only), `service.logsClearState`, and `includeCleared` on `service.logs`. The start time is `max(range, clear)`; no protocol change, because `since` already carried it. Migration `0024_service_log_clear` adds the table `service_log_clear` (one row per service, or per cleared container, upserted), which goes with its service and organization.

### Removed

- The local-only Clear button of the log viewer.

## [0.5.7]

### Changed

- **A new container log viewer**, on the service's Logs tab and on the Logs page. One row per event: a coloured bar (info, warning, error, debug), the real time of the line in your locale and time zone with seconds, a level pill and the message, with a faint tint on warnings and errors. Stack traces and indented lines stay with the error above them. Controls: a container picker (every replica, a held canary and the previous container, each with its short id, state and uptime), **Limit to** 100 to 5,000 lines, **Time range** from 5 minutes to 24 hours, **Log type**, search with highlights and a match count, **Pause** with an "N new lines" button, **Copy**, **Download logs**, and a **Raw** toggle that shows the plain text as before (remembered in the browser). Rows are windowed, the buffer is capped at the limit, and log text is only ever drawn as text.
- The level of a line is worked out in one place: JSON `level`, `severity` or `lvl`, logfmt `level=`, glog prefixes, upper-case level words anywhere, level words near the start; stderr counts as an error only when nothing else says otherwise. Status codes are not levels.

### Added

- Agent protocol, backward compatible: `stream.logs` takes optional `containerId`, `since` (unix seconds) and `timestamps`, and a new operation `workload.containers` lists a workload's containers. An older agent ignores the new fields of `stream.logs` (it merges all replicas and sends no timestamps, so rows show arrival time) and refuses the new operation, which the API turns into "not supported" and the viewer into "All containers, merged".
- API: `service.containers`, and `service.logs` accepts `containerId` and `range` (`5m`, `30m`, `1h`, `6h`, `24h`).

### Removed

- The old line viewer on the Logs tab, its history menu (now **Limit to**) and the `log-stream-model` it used.

## [0.5.6]

### Fixed

- **The updater could not download any update since 0.5.4.** The hardening in 0.5.4 checked every redirect target with the same strict rule as an operator-typed address: no query string and at most 512 characters. GitHub answers a release download with a redirect to a long signed address (`release-assets.githubusercontent.com/...?sp=r&sig=...`), so `berth update` stopped with "redirects to a URL that is not an acceptable https URL". Redirect targets may now carry a query string (only the characters `& = % + - . _ ~ , : @ /` and letters and digits) and up to 2048 characters; they must still be plain https with no user information and no fragment, and every host is still resolved once and refused unless all its addresses are public. The updater also reads the redirect status when the header line ends in a carriage return, which real servers send. The updater tests now emulate GitHub's signed redirect chain, which they did not before.
- **If your server is stuck on 0.5.4 or 0.5.5** and `berth update` says the redirect is not acceptable: run the installer again, which replaces the updater scripts and upgrades in place: `curl -fsSL https://berth.wcws.net/install | sudo sh`. Your data and settings are kept. After that `berth update` works again.

## [0.5.5]

### Fixed

- **A cleanup preview promised more than it freed.** The preview called the sum of "size minus shared size" of every image a minimum ("at least 25.3 GB"), but the run freed 19.9 GB. On Docker's containerd image store the engine's shared-size figure does not describe what removing an image frees (it counts content, not the unpacked snapshots, and does not account for layers held by images that stay), so the sum was not a lower bound. A minimum is now stated only on Docker's classic storage drivers (`overlay2` and the like), where shared size is exactly the layers other images hold too. Everywhere else, including when the engine cannot be asked, no minimum is claimed: the preview reads "an amount that is not known, at most about X", and the usage card says "at most about X". The disk usage card and the preview use the same rule.
- **The freed space was not measured, and nothing said why.** The agent read the free space with `statfs` on Docker's data folder, which belongs to root with mode 0710 and cannot be opened by the unprivileged agent user, so that folder was silently left out and the containerd folder was only tried when the engine reported a containerd store. A run that found nothing to read fell back to a sum of image sizes without any explanation. The agent now places each data folder on its disk through `/proc/self/mountinfo` and reads that mount point, which needs no access to the folder, always looks for `/var/lib/containerd` as well, reads each disk once, and when it still cannot read the disk it records why (`measuredNote`) on the run, and the history shows "not measured" with the reason instead of an estimate. This was found by reading the code, not reproduced on the server, so the first real run after this release is the check.
- **The reading after a run came too early.** containerd releases snapshots in the background after images are removed. The agent now reads the free space again every second for at most ten seconds and stops once it has stopped changing (two unchanged readings above the starting point), so late garbage collection is included.

## [0.5.4]

### Security

- **Instance operator.** Some actions act on the whole instance, not on one organization: the platform backup (a dump of the whole database), the updater and its settings, the platform facts and self check, and the platform log records that belong to no organization. They were allowed to the owner or admin of any organization. They now need the organization that runs the instance, which is the one first-run setup created, and the usual permission in it. Anyone else gets a clear refusal, the left menu hides these pages, and a scheduled platform backup of another organization no longer runs. The release announcement notification now goes to that organization only. A single-organization instance behaves exactly as before. Upgrade note: the migration marks the oldest organization as the operator (the one setup created); on an instance with several organizations, check that is the right one. At most one organization can be the operator.
- **Deploy hook tokens in logs.** The request log, the cross-origin refusal log and the unhandled error log recorded the full path of `/hooks/deploy/<service>/<token>`, so the token reached the log viewer and the log files. The token is now replaced by `[redacted]` before logging (encoded forms, trailing slashes and doubled slashes included), and so are invitation ids in `/invite/<id>`. The production proxy has a router for `/hooks/deploy/` that is left out of its access log (`deploy/traefik/dynamic.yml`, Traefik 3.7). Existing log lines are not rewritten, so treat deploy hook URLs that were used before this release as seen by anyone who could read the logs and regenerate them where that matters.
- **Single sign-on roles.** Creating or changing a provider only checked that its roles exist. A member holding `sso:create` could name the admin role as the default and sign in as admin. The default role and every group mapped role must now be roles the person saving could assign themselves, and never owner. At every sign-in the role is checked again against the person who last set the roles: if they left the organization or lost the permissions, new people are refused (and existing members are not moved) until someone who holds them saves the provider again. Upgrade note: existing providers keep working while their creator is still a member holding those roles.
- **Single sign-on and other organizations' invitations.** An identity provider of one organization could create an account for any email in its allowed domains and then read and accept another organization's pending invitation for that address. An account created by single sign-on is now bound to the organization of the provider and can only see and accept that organization's invitations. Upgrade note: accounts created this way before the upgrade are bound where the audit log still has their provisioning record. The public provider list on the sign-in page shows only the instance's own providers until an email is typed, then also the providers that accept that email's domain.
- **Password reset links.** An admin could create a reset link for someone who held a small role in their organization but was an owner of another. A reset link is now refused for anyone who is a member of any other organization. The person who runs the server can still print a link.
- **Open redirect after single sign-on.** The return path accepted a TAB or other control character (`/\t/host` is read by browsers as `//host`). Control characters, backslashes, anything that resolves to another origin or to `//host` after dot segments, and API paths are refused; the browser sign-in page applies the same rule.
- **Backup endpoints and metadata addresses.** The backup destination check now uses the shared list of cloud metadata addresses (AWS, GCP, Azure, Alibaba, Oracle and link-local, IPv4-mapped forms included). The node resolves a custom S3 endpoint when it uses it, refuses any address that list forbids (a host name that resolves to one included), and resolves again for every connection so a changing DNS answer cannot slip through. Loopback and private object stores stay allowed as before.
- **Sign-in lockout.** Every sign-in attempt, right or wrong, counted against the account, so anyone could keep an owner out. Now only failed attempts count and a correct password never does, in three limits: per account and client address (10 per 15 minutes), per client address over all accounts (40 per 15 minutes) and per account over all addresses (30 per hour), which stops a botnet that spreads its guesses. While the per-account ceiling is tripped, only addresses that completed a sign-in for that account in the last 30 days (read from the `auth.login` audit entries; IPv6 by /64) still get through, under their own limits, so the real owner is not locked out. The first trip per account and hour is written to the audit log as `auth.login_ceiling`, with the account and the count only. An owner who signs in from a new address during an attack is refused until the hour is over; they can sign in from a known address instead, or the server operator can restart the control plane to clear the counters. IPv6 clients count by their /64 network.
- **Rate-limit buckets.** A bucket that is blocked is never evicted when the table is full (a new key is refused instead), and IPv6 addresses share one bucket per /64 in the request, procedure, deploy hook, git and GitHub App webhook, GitHub App callback and terminal limits.
- **Labels in a tenant image (runtime).** A container's labels are its image's labels overlaid with the ones the runtime sets, so an image that carried `wcws.io/routing` (valid in shape, for a host it did not own) survived on an internal service and was read back as the workload's routing on restart, rollback or canary abort. Now every reserved `wcws.io/` label is set explicitly on every container the runtime creates, empty when the feature is off; the routing and scaling labels are parsed with a strict schema (integer port, the control plane's host, path and redirect validators, bcrypt hashes, unknown keys refused), so a port such as `80@169.254.169.254:80` is never passed to the proxy; an image that carries a reserved label is refused at deploy with a policy error; and a routing restored from labels may not claim a host and path another workload on the node already serves. Exposure and policy gates remain control plane checks; the node cannot see them.
- **Schedules and the terminal.** A schedule runs a shell or program in a service like the terminal does, but needed only `schedule:*`. Creating a schedule, changing its command (command or argument list) and running it by hand now also need `terminal:exec`. Other roles can still rename, retime and pause a schedule. The output of a run and its error text are shown only to callers holding `terminal:exec`; others see status, times and exit code (`outputHidden`).
- **Tag-less images.** `node` is saved as `node:latest`, and the node pulls with an explicit tag, because the Docker Engine API pulls every tag of a repository for a name without one.
- **Resource ceilings.** Optional organization limits on memory and CPU per replica, volumes per service and volume size, checked on save and again by the node (Docker does not enforce volume sizes itself, so the volume limit restricts what can be asked for).
- **Host name capture.** A new domain whose host another service serves at a shorter path (`/login` next to `/`) is refused, with a message that does not say whose route it is, unless the organization turns on `allowDomainPathSplit`. Only new domains are checked, so existing routes keep working. Host names are still not ownership-verified; the domains guide says so.
- **Audit chain.** The chain is now keyed (HMAC-SHA256) with a key derived from the master key and kept outside the database. Rows written before the upgrade stay unkeyed and verify as before; the first keyed row marks the switch, and an unkeyed row after a keyed one is refused. `audit.head` exports the head hash (operator organization), `audit-verify` and `audit.verifyChain` report where the keyed chain starts. The audit guide now says what this detects: accidental or partial edits and edits by someone without the key; it does not stop someone who holds the database and the master key, and cut-off entries are only noticed if the head hash was kept elsewhere.
- **Notifications.** A failed answer from a webhook, Gotify or ntfy target keeps only the status and at most 200 redacted characters, and nothing when the channel may point at a private address. The Teams host list is now the hosts Microsoft documents (`*.webhook.office.com`, `*.logic.azure.com`, `*.environment.api.powerplatform.com`, `outlook.office.com`) instead of all of `office.com` and `microsoft.com`.
- **Scale to zero with basic auth (fix).** After a wake, the replayed request lost its Authorization header and got 401. The proxy still asks for the password first (a request without it is answered 401 and wakes nothing), and a route that points at the waker now keeps the header for the replay.
- **Pending invitations.** A unique index allows one pending invitation per organization and address; inviting again after one expired works.
- **Host updater.** The root updater now resolves the host of every download once, refuses a host that resolves to a loopback, private, link-local, CGNAT, multicast or cloud metadata address (IPv6 equivalents included) and connects to exactly the addresses it checked with `curl --resolve`, redirects included. Redirects are followed by the script, at most five, each checked the same way. The signature chain is unchanged. The updater needs `getent` (part of libc on Debian and Ubuntu).

### Changed

- Four additive migrations: `organization.is_operator` (with a unique index so at most one organization is the operator), `sso_provider.roles_set_by` plus `user.sso_organization_id`, and a unique index on pending invitations (`invitation_pending_uq`, per organization and lower-cased address). The last one first marks expired pending invitations `expired` and keeps only the newest pending invitation per organization and address, marking the older ones `revoked`; nothing is deleted.
- New organization policy fields, all off or empty so existing organizations are unchanged: `maxMemoryMiB`, `maxCpuMillis`, `maxVolumes`, `maxVolumeGiB` (empty means no limit) and `allowDomainPathSplit`. They are on **Settings**, **Policy**.
- Upgrade notes: a schedule created by someone without the terminal permission keeps running, but creating or running schedules and changing their command now needs it (owners have it by default). Sign-in lockout limits changed (see Sign-in lockout). Hosts the updater downloads from must resolve to a public address, and `getent` must exist on the host.

## [0.5.3]

### Added

- A real **Logs** page in the left menu. Pick any app or database from a searchable list grouped by project and environment, with a dot for its state, and read its live output with the same history menu, search and follow as the service's Logs tab. The choice is kept in the address (`/logs?service=ID`), a service that is not running says so, a stopped or failed service still shows the history its server keeps, and an organization with no services is offered **New app or database**. Needs `logs:read`.
- Cleanup target **Untagged images**: leftovers from builds that have no name and no container. They are removed whether or not Berth built them, never when a container (running or stopped) uses them, and never when younger than one hour. It is ticked by default in the manual cleanup and in new schedules. Schedules saved before this release read it as off, so they keep doing exactly what they did.
- The server page has a **Danger zone** at the bottom of the Overview tab with **Revoke** and **Delete**. Both need the server name typed. **Delete** is switched off, with the reason, while apps or databases still run on the server, and the API refuses it too with the same wording (`node.delete` already refused; its message now says how many apps and databases are left). **Revoke** warns that the apps keep running but Berth can no longer manage them until the server is enrolled again.

### Changed

- Disk usage and cleanup figures are honest. Images that a container uses are never counted as reclaimable (the old figure called all of them reclaimable on Docker's containerd image store). Image sizes overlap when layers are shared, so a preview now says "at least X, up to Y", and a real run records the space it really freed, measured as the free space of Docker's data disk before and after. The history marks older runs and unmeasured ones with "about".
- The agent lists untagged images and reads how much of each image is shared (`shared-size`), so the Resources tab shows build leftovers that `docker images` hides on the containerd image store.
- The server page shows when the agent was last seen once, under the title ("Last seen 12s ago"); the duplicate in the details grid is gone.
- The New button is no longer in the top bar. It stays on the Overview, the Projects page and each project page. The guides say where to click.

### Fixed

- "Last seen" on the server page stopped at the last reconnect. The heartbeat write that is meant to refresh it every 30 seconds failed on every attempt (a date passed through a raw SQL template is rejected by the database driver) and only logged a warning. It now goes through typed operators and has a test.
- Cleanup freed far less space than it reported: untagged leftovers have no Berth label, so no target ever removed them, and the reported size was the sum of image sizes, which counts shared layers many times.

### Removed

- The placeholder page for sidebar sections without a data page (`SectionPage`, the `empty` text of every navigation entry and the list of real sections). Every section has a real page now, and the route table test fails for a navigation entry without a route.

## [0.5.2]

### Removed

- The animated **New** button at the top of the sidebar (added in 0.5.1) is gone: its label drew as a white box in some browsers, and New already has a place in the top bar and in every project. The top bar button is back on every screen size.

## [0.5.1]

### Changed

- The **New** button is now at the top of the sidebar, full width, where people look first. A light travels around its border and the label shines slowly; both stop for people who ask for reduced motion. With the sidebar collapsed it becomes a square with the plus. The small button in the top bar stays only on narrow screens, where the sidebar is a drawer.

## [0.5.0]

### Added

- Guided create flow. A **New** button in the top bar (and on the dashboard, the project list and each project) opens four cards: app from a Git repository, app from a Docker image, database, template. You no longer have to create a project and an environment first: "Deploying to" on the page picks an existing project, or creates one together with a `production` environment in one transaction. Pages: `/new`, `/new/git`, `/new/image`, `/new/database` and `/new/progress/:serviceId`.
- One configure page for an app: name, branch, build (detected, with a **Change** link), port (read from the Dockerfile `EXPOSE` when possible, else 3000), environment variables (paste a whole .env file; names containing SECRET, KEY, TOKEN or PASSWORD are stored as encrypted secrets with a lock to flip), **Add a database** (PostgreSQL, MySQL, MariaDB, MongoDB, Redis, created in the same step and linked through `DATABASE_URL`, `REDIS_URL` or `MONGODB_URI`), and a domain (a free `<name>.<server ip>.sslip.io` address with HTTPS, or the organization base domain when set, never offered when the server has no public address; or your own domain with the exact DNS record). Everything else is under **Advanced settings**, which opens the full service form filled with the same answers. The page builds its service through the same form builder and `service.create` as the full form, then `service.deploy`.
- Database flow: engine cards, suggested name, recommended version with a **Change** link, Small, Medium or Large described in plain words, then connection details (password behind the audited reveal), **Connect an app** and **Import data**.
- Live progress page: Queued, Building, Starting, Live with the streamed log, plain explanations of failures with a next action, and **Open site** when live.
- API: `project.createWithEnvironment` (needs `project:create` and `environment:create`, writes both audit entries in one transaction) and `gitProvider.inspectRepository` (reads the Dockerfile, package.json and a few other root files through the provider with the provider's own token; falls back to "not detected" when the provider cannot be read).
- Shared: `expectedAddressOf` moved to `@wcws/shared`; new `generatedHost` and `hostLabelOf` build the free address.

### Changed

- Guides: "Deploy your first app" is rewritten for a complete beginner (app, database and domain), and the Git, image and database guides describe the quick way.
- The full service form accepts a hand-off from the guided page, and its environment section shows a variable that will be saved as a new secret.

## [0.4.2]

### Fixed

- The **Import data**, Terminal and Backups tabs were out of reach for a database opened from a project: the project's service list and every other link opened the generic service page. A managed database now always opens on its own Databases page, from the project list, Monitoring, the Docker page, deployments and the rest. The database page lost its "Service" link, which would only have led back.

### Changed

- Guides: the audit log guide lists `database.password_rotate`, `database.external_access`, `database.import_start` and `database.import_finish`; the scale to zero guide gives the `ufw` command for servers set up before 0.4.1 and notes that scanner traffic can keep a public app awake.

## [0.4.1]

### Added

- Database import. The database page has a new **Import data** tab: describe the source (connection URL or fields), test the connection (a short job on the target's node reports the engine, version, size and table, collection or key count), see whether the source can go into this target, optionally empty the target first (typed database name, safety backup on by default), watch the status, elapsed time and log, cancel, read the verification table with mismatches highlighted, and see past imports. The guide is "Move a database to Berth". It copies another server's database into a Berth managed database of the same family (PostgreSQL to PostgreSQL, MySQL and MariaDB either way, MongoDB to MongoDB, Redis to Redis). New API procedures `database.importProbe`, `importStart`, `importStatus`, `importCancel` and `importList`. The work runs in short-lived locked-down containers on the target's node, one per phase: detect, probe, safety backup, wipe, copy and verify. The safety backup must finish before the wipe starts. New node commands `job.import` and `job.cancel`, streamed as `job.log` events; the node resolves the source host itself, refuses cloud metadata addresses always and private ones unless allowed, and pins the checked address for the container. New permission `database:import` (owners and admins) needed together with `service:update`, new organization policy `allowPrivateImportSources` (off by default), audit actions `database.import_start` and `database.import_finish`, tables `database_import` and `database_import_log` (migration 0020), and pinned client images per engine version in the database catalog. Source credentials reach the job through its environment only and are never stored. An import that was running when the API restarted is marked failed with a reason. Redis imports run through a small Node program that scans the source and restores each key with its remaining time to live.

### Fixed

- A service that sleeps (scale to zero) could not wake on a server with an active `ufw` firewall: the edge proxy could not reach the waker on the host, so the first visit waited 30 seconds and got a 504. The agent installer now allows that one port (18099, TCP) from Docker's private address ranges when `ufw` is active. Servers installed earlier need the rule once: `sudo ufw allow from 172.16.0.0/12 to any port 18099 proto tcp` and the same for `192.168.0.0/16`.
- The first visits right after a wake could get a 508 "Loop detected" answer, because the proxy takes a second or two to switch the host's route from the waker to the running service. The waker now sends the request again until the route is live (up to about 5 seconds); the service never sees the request twice.

## [0.4.0]

### Changed

- A rollback now makes the rolled-back state the saved state, as Heroku does. It writes a new revision (next number, note "Rolled back to revision N") that copies the chosen revision's spec, saves it as the service's spec and current revision, and deploys it with the image that revision last ran with (no rebuild). Later deploys, deploy hooks and pushes keep the rolled-back spec instead of undoing it. Rolling back to the revision that is already saved and running is refused. A revision that ran on another server than the service runs on now is refused too. `service.rollback` returns `revisionId` and `revision` as well. New column `service_revision.restored_from_id` (migration 0019), which image lookup follows.

### Added

- Database page actions: Deploy, Reload, Stop or Start and Terminal, with the same procedures and button states as the service actions bar.
- Engine terminal: `mode=engine` on `/ws/terminal/:serviceId` starts psql, mysql, mariadb, mongosh or redis-cli in the database container, logged in from the container's own environment. No password appears in a command line or in the audit entry. It needs `terminal:exec`.
- `database.rotatePassword` changes the password inside the running database first and stores the new secret and the audit entry in one transaction only if that worked (three attempts; a store failure after the database changed is reported loudly, without values). MySQL, MariaDB, MongoDB and Redis are redeployed so the container environment matches; PostgreSQL is not, because it reads no password variable after its first start. `database.linkedApps` lists the apps of the same environment that link to the database, and the dialog offers to redeploy them.
- External access for databases, off by default: `database.externalAccess` and `database.setExternalAccess` publish the database port on all interfaces through the existing published port rules and the organization policy, with a suggested free port, the server's public address when known, the reason a switch is disabled computed on the server, and the masked external connection string. Audit action `database.external_access`.

### Not included in this version

- Database import from another server (`database:import`, `allowPrivateImportSources`, the `job.run` and `job.cancel` node commands) is not implemented.
## [0.3.1]

### Added

- Release command. A service can have a command that runs once before each deployment gets traffic, for example `npx prisma db push` or `npm run migrate` (`releaseCommand`, up to 64 arguments of up to 1024 characters, and `releaseTimeoutSec`, default 300 and at most 1800, both optional). The node runs it with the new `workload.release` command in a short-lived container made from the new image, with the service's variables, secrets, resolved database links, network, user, limits and read-write volumes, and with no ports and no restart policy. The output streams into the deployment log as `release.log` events, with secret values removed. Exit code 0 continues; any other code or a timeout fails the deployment and the previous revision keeps serving, because nothing is applied before the command succeeds. It uses the existing deploying stage, so no deployment status and no migration were added. Rollbacks, restarts and moves do not run it; every other deployment does, including a redeploy of the same revision. Kubernetes nodes refuse it with the policy code `K8S_RELEASE_COMMAND_UNSUPPORTED`. The Advanced section of the service form has a **Release command** field (one line, split like a shell would) and a **Time limit** field.

### Fixed

- Redis connections. The connection URL of a Redis database is now `redis://default:<password>@host:6379`, and the username shown by the connection panel, the database list and the `username` part of a database link is `default`. The old form, with an empty user, failed with `WRONGPASS` in `redis-cli -u` on Redis 7.2 and newer. Apps that link a Redis database pick up the new URL on their next deploy.

## [0.3.0]

### Added

- Service actions. The header of a service now has **Rebuild** (deploy again and build without the layer cache), **Reload** (restart the running containers without building) and **Terminal** (open the terminal tab). Every action stays visible; one that cannot run is disabled and its tooltip says why (missing permission, a deployment in flight, a stopped or never deployed service, an image service that has nothing to build). Stop still asks for confirmation. `service.deploy` takes an optional `noCache`, stored on the deployment and sent to the node in the signed `build.run` command.
- Advanced section in the service form, after Security. It holds the start command, arguments and working directory (moved from Source) and new settings: `user` (numeric `uid` or `uid:gid`), `hostname`, `restartPolicy` (`no`, `on-failure`, `always`, `unless-stopped`; the default stays `unless-stopped`), `ulimits` (up to 16, soft not above hard) and `extraNetworks` (up to 8 existing Docker networks). Changing any of them recreates the containers. The Restricted pod security profile still refuses root through the new `user` field. Kubernetes nodes refuse ulimits, extra networks and the `no` and `on-failure` restart policies with a clear message instead of ignoring them.
- Organization policy `allowExtraNetworks`, off by default, with a switch on the Policy page. Names starting with the platform prefix `wcws-` and the `bridge`, `host` and `none` networks can never be joined, so a service cannot enter another environment's network. The node checks the flag again before it joins a network.
- Build secrets. A Dockerfile build can take build arguments from environment secrets (`source.build.argSecrets`, up to 32). The control plane reads the values when the build runs and sends them in the signed build command; the service settings, revisions, logs and audit entries hold only the names, and the values are removed from every build log whatever their length. Builds on a node use the Engine without BuildKit secret mounts, so these values stay in the image history.
- Validate DNS on each domain row (`service.checkDomain`, rate limited). It resolves the A and AAAA records on the server, refuses internal names, never reports a private address as correct, recognizes Cloudflare by its published address ranges, and compares the answer with the address the service's node connects from. The result is one of `ok`, `wrong-address`, `unresolved`, `proxied` or `unknown-address`, the last when the server's public address is not known. The gateway now records the address a node connects from (`info.connectedFrom`).
- Deploy hook. Each service can have a secret URL, `POST /hooks/deploy/<service id>/<token>`, that queues a deployment of the current settings (`?noCache=1` rebuilds without the cache) and answers 202 with the deployment id. Only a SHA-256 of the token is stored, a wrong token and an unknown service get the same 404, calls are rate limited per address and per service, and the audit entry never holds the token. The Deployments tab shows the hook, reveals the URL once after it is made, and regenerates or removes it after a confirmation (`service.deployHookInfo`, `regenerateDeployHook`, `removeDeployHook`, all needing `service:update`).
- Migration `0018_service_deploy_hook_no_cache` adds the `service_deploy_hook` table and `deployment.no_cache`. It only adds and is safe to apply on a running installation.

### Changed

- The **Restart** button is now called **Reload**; it still calls `service.restart`.
- The start command fields moved from the Source section to the new Advanced section. Existing services keep their values.
- The container user is now derived from `user` when it is set, and from the Security section otherwise, so existing services get the same container configuration and are not recreated.

## [0.2.9]

### Added

- Database links. An app can now take a database's connection from the database itself: in the **Environment** tab, under **Linked databases**, pick a database of the same environment, a variable name (`DATABASE_URL`, `MONGODB_URI` or `REDIS_URL` is suggested for the engine) and which value the variable gets (connection URL, host, port, username, password or database name). The control plane reads the connection on the server while the app is deployed and sends it to the node, so the password is never typed, shown or stored: the service settings, revisions, deployment rows, audit entries and API answers hold only the variable and database names, and the URL and password are hidden in deployment logs like a secret. Linking needs the permission to edit the service, not `secret:reveal`. A deploy fails with a clear message if the database is gone, is not a database, was never deployed or has lost its password secret, and the form warns about a missing database before you deploy. Links apply at run time, not during a build. A variable name can be set once across plain variables, secrets and links, and a database cannot link to another database.

## [0.2.8]

### Fixed

- Apps with longer names answered 502 behind the edge proxy. A container's name doubles as its hostname on the environment network, and names over 63 characters cannot be resolved by Docker's DNS, so the proxy could not reach the app. Container names are now at most 63 characters (shortened with a hash, so every revision and replica keeps its own name). A service whose container name was too long is recreated on its next deploy.

## [0.2.7]

### Changed

- The service list shows what is really happening instead of the desired state. A service that was never deployed says "Not deployed" (it used to show a green "Running"), and the other states are Deploying, Deploy failed, Running, Stopped and Rolled back. The state comes from the newest deployment.

### Fixed

- Git and upload deploys on a single Docker server no longer fail at "image push failed". The image is now built on the node and run from there, and nothing is pushed, so no registry is needed. When the app runs on a different node than the one that builds it, or on Kubernetes, the build registry is still used as before. Images built this way live only on that node: an image cleanup that removes unused images also removes the images of older revisions, so a rollback or restart to one of them stops with "The image built on this node is no longer here" and a new deploy builds it again. Image scanning of such an image runs on the same node from an export of the image. The name prefix for these images is reserved, so a service cannot use it as an image source.

## [0.2.6]

### Fixed

- A node agent can update itself. The update check refused every agent package because it contains pnpm's relative links, so "Update agent" always failed after downloading. The check now accepts a link only when its target is relative and stays inside the package, and nothing is stored beneath any link, so an archive still cannot write outside its own folder. Plain files and directories are unchanged. A server running an agent older than 0.2.6 cannot apply this update by itself: run the agent installer once more on it (it is safe to repeat) to bring in the fixed update script.

## [0.2.5]

### Fixed

- Apps on a Docker server can now be reached from the internet. The agent started the edge proxy on the loopback address only, so ports 80 and 443 were closed to visitors. The installed agent now sets `WCWS_EDGE_BIND=0.0.0.0`, and the proxy is recreated on the new address the next time the node is prepared. A server that was enrolled with an earlier agent needs the agent installer run again (it is safe to repeat), or the line added to its systemd unit.

## [0.2.4]

### Fixed

- Published releases now include the node agent package, so the agent installer works on a new app server. Releases 0.2.0 to 0.2.3 shipped only the control plane.

## [0.2.3]

### Added

- The service and Docker Compose forms now let you choose a repository and a branch from the ones your Git provider can see. Pick a provider first, then use Browse repositories and Browse branches. Typing the address by hand still works.

## [0.2.2]

### Added

- A bar across the top of every page tells owners and administrators when a newer signed release is available, with a button to review and install it. A normal update can be dismissed until the next version, and a required one cannot.

### Changed

- Berth now looks for a new release about every six hours instead of once a day. The setting is called "Check automatically".

### Fixed

- Connecting a GitHub App no longer ends with "Sign in to Berth" after you return from GitHub. Session cookies are strict, so the browser left them off the redirect that comes from github.com. The two return addresses now bounce once through Berth's own page, which carries the cookie. Cookies stay strict everywhere.

## [0.2.1]

### Fixed

- Connecting a GitHub App no longer fails in the browser. The page's security policy blocked the setup form from being sent to github.com. Forms may now post to this site and to github.com only.

## [0.2.0]

### Changed

- The product is now called Berth (formerly WCWS Control). Only what people read changed: the product name in the web UI, the sign-in page, emails and notifications, the CLI and agent help text, the documentation, the new wordmark and favicon, and the release package names (`berth-control-<version>-linux-<arch>.tar.gz`, `berth-agent-<version>-linux-<arch>.tar.gz`). Technical names keep their `wcws` spelling so running installs keep working; `docs/INTERNAL-NAMES.md` lists them and says why. `pnpm brand:check` (part of `pnpm gate`) fails when the old name appears in user facing text.

### Added

- GitHub App support. One click in Settings, Git providers creates a GitHub App from a manifest (optionally under an organization); the person installs it on an account and picks repositories, and Berth then lists and clones with short lived installation tokens and receives push and pull request webhooks for every installed repository with no per repository setup. New `githubApp` API module (`githubApp.startManifest`, `githubApp.list`, `githubApp.installUrl`), REST routes `GET /api/github-app/callback` and `GET /api/github-app/installed`, and `POST /hooks/github-app/:githubAppId`, which verifies the app's webhook secret and then runs the same delivery pipeline as `/hooks/git/:providerId`. New `github_app` table (private key, client secret and webhook secret envelope encrypted with row bound AAD) and `git_provider.github_app_id` and `installation_id` with `token` now nullable and a check that exactly one credential kind is set (migration `0017_github_app`, additive). Installation tokens are cached in memory until five minutes before expiry with one request in flight per provider; the flow state is sealed with the master key, valid 15 minutes and single use, and every callback needs the same signed in user with permission to create Git providers. App providers show an App badge and "Webhooks are automatic". Removing a provider never deletes the GitHub App. GitHub.com only; GitHub Enterprise Server still uses an access token. Existing token providers are unchanged. Audit actions `githubApp.create` and `githubApp.install`.
- Password recovery for a self hosted install, without email. Owners and admins (permission `member:reset_password`, new, held by both built in roles) create a one time reset link for a member from Settings, Members (key icon, `passwordReset.create`): 32 random bytes plus a public id, only a SHA-256 of the secret stored (new `password_reset` table, migration `0016_password_reset`), constant time compare, bound to one user, valid 30 minutes, single use, an earlier unused link for the user is invalidated. Never for yourself, for an owner only from an owner, and not for someone who holds permissions the caller lacks. The link opens the new public page `/reset-password#token=...` (token in the fragment, checked and redeemed by POST so it is in no URL or Referer) where the person chooses a new password; redeeming sets it, ends every session and trusted device of the account and keeps two-factor, passkeys and API keys. Same generic answer for every bad token, per address and per token rate limits, and every issue, redeem and refusal is audited (`auth.password_reset_issue`, `auth.password_reset_redeem`, `auth.password_reset_failed`) without secrets. The sign in page has a collapsed "Forgot your password?" hint that names who can help and shows the operator command.
- `wcws reset-password --email <address>` prints a 30 minute reset link (works for owners) and `wcws reset-2fa --email <address> --yes` turns two-factor off for an account (refuses without `--yes`); both are audited as the system (`auth.password_reset_issue`, `auth.2fa_reset`). Documented for the production container as `docker compose exec control-plane wcws ...` in `docs/OPERATIONS.md` and the help guides.
- Built-in uptime monitoring and public status pages (backend, agent and tests; the web UI is not built yet). New `uptime` API module: http, tcp and tls-expiry checks from the control plane (through the SSRF guard: public hosts only, redirects only to the same host over https, size and time caps) or from a node (new agent op `probe.run`, new `probe` capability; private targets only for a check bound to a service on that node or with the org policy `allowPrivateProbes`; cloud metadata addresses never). One check per public domain of a service (`uptime.check.addFromService`). Scheduler with advisory lock, persisted next run, jitter and bounded concurrency; raw results kept 7 days, hourly roll-ups 400 days. Hysteresis state machine (up, degraded, down), automatic incidents with duration, manual incidents, maintenance windows, 24h/7d/30d/90d uptime, p50/p95. Events `uptime.down`, `uptime.up`, `uptime.degraded`, `uptime.cert_expiring` in the notification rule editor, audit for config changes, permissions `uptime` and `statusPage`. Status pages are unpublished by default and served unauthenticated at `GET /api/status/<slug>`, `/status/<slug>/feed.json` and `/status/<slug>/feed.atom` (rate limited, 15 s server cache, only display name and state leave). Address classification moved to `@wcws/shared` (`net-guard`); `safeFetch` gained HEAD, `allowPlainHttp`, `verifyTls`, `truncateAtMax` and certificate expiry, plus `safeTcpConnect` and `safeTlsPeer`.
- Autoscaling and scale-to-zero. `spec.scaling` (off by default): `fixed` or `auto` mode, min and max replicas, CPU, memory and requests-per-replica targets, cooldowns, an averaging window and `sleep` (idle minutes, wake timeout). New agent op `workload.scale` and `Runtime.scale` for both drivers, the `sleep` agent capability, and a per-node waker in the agent that wakes sleeping services on their first request and answers with a self-refreshing page when the wake takes too long. New `autoscale` API module (control loop with advisory lock, `autoscale_state` and bounded `autoscale_decision` tables, manual `scale` and `wake` with audit), events `autoscale.scaled`, `autoscale.slept`, `autoscale.woke` in the notification rule editor, a Scaling configuration section, replicas and a Wake now button on the Overview, and a Scaling activity list on the Metrics tab.
- Software updates. Releases are published as files over https with a manifest (`release.json`) signed by an offline Ed25519 key that is pinned into the control plane image and the agent package. Settings > Updates (owners and admins read, owners install): check now and daily, release notes, live progress, history, `update.available` notification event, sidebar badge. A host-side `wcws-updater` (systemd path unit, `check|apply|rollback|status|auto`) re-verifies everything itself, refuses downgrades, backs up the database and rolls back automatically. Agents update through the new signed `agent.update` op (capability `update`, mTLS download from the control plane, root swap helper with a 2 minute rollback). `scripts/release-keygen.sh`, signed `release.json` from `scripts/package.sh` and `scripts/package-agent.sh`, `docs/RELEASING.md`.
- Progressive delivery judged by real traffic: `strategy.slo` (canary only, off by default) turns a canary
  into a stepped rollout (default 5, 25, 50 percent) that is promoted or rolled back automatically from the
  error rate (5xx) and p95 latency of the canary against the stable revision, measured from the proxy
  access records over the same window. Thresholds: error rate, absolute p95, p95 regression, requests per
  step, and a policy for too little traffic (extend up to three times then roll back, promote, or roll
  back). Both drivers hold the canary at 0 percent (`apply` returns once it is healthy), then
  `workload.canary.setWeight`, `workload.canary.promote` and `workload.canary.abort` carry out each
  decision. Proxy backends carry the revision so `request_log` records which leg answered
  (`variant`, `revision`). Deployment detail shows a live canary panel; `deployment.promoteCanary` and
  `deployment.abortCanary` (deployment:rollback or service:deploy, audited) decide by hand; events
  `canary.step`, `canary.promoted`, `canary.aborted` are available to notification rules. A restarted
  API resumes a rollout from its stored state; the time-gated canary is unchanged without `slo`.

- Production hardening: graceful shutdown of the API (drain, cut live streams and terminals, stop
  schedulers, hand off running deployments, close the database) under a hard deadline
  (`WCWS_SHUTDOWN_TIMEOUT_SEC`); the agent exits non-zero when it cannot stop in time.
- Crash policy: an uncaught exception or unhandled rejection is logged with its origin, the log is
  flushed and the process exits 1.
- Database: configurable pool, statement, idle and connect timeouts (`WCWS_DB_*`), connection retry
  with backoff at startup, migrations serialised by an advisory lock and refused when the database
  schema is newer than the code, additive indexes for retention and the deploy queue.
- `/readyz` checks the database and the critical loops (deploy engine, agent gateway) and answers
  503 while draining; `/healthz` stays a plain liveness check.
- Limits: per-route-class request body caps, per-user and per-organization caps on live streams,
  a bounded rate-limiter table, a per-deployment cap on stored log lines.
- Retention for deployment logs, webhook delivery ids, expired sessions, verification challenges and
  enrollment tokens (`WCWS_RETENTION_*`).
- Startup refuses unsafe production settings (plain http on a public host, non-https gateway URL,
  placeholder master key, key files readable by others) and ignores `data/.env` in production.
- Log redaction by key shape, so new credential fields are covered without editing a list.
- `scripts/audit.sh` (fails on high or critical production advisories), `LICENSE`, `NOTICE`,
  `THIRD_PARTY_NOTICES.md`, `docs/RUNBOOK.md`, a production checklist in the deployment docs.

### Fixed

- A sign-in request with an oversized body could hold its connection open until the server's
  request timeout.
- Override for the vulnerable esbuild 0.18 that drizzle-kit pulled in (GHSA-67mh-4wv8-2f99).

## [0.1.0]

First internal build: projects, services, deployments, agents, templates, databases and backups,
notifications, schedules, RBAC, audit log, Docker and Kubernetes runtimes.
