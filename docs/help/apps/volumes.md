---

title: Volumes
summary: Keep files such as uploads and database files safe across restarts and deploys.
order: 240
tags: [volumes, storage, persistence, data]
audience: beginner
---

By default, everything your app writes inside its container is thrown away on every deploy, restart onto a new container, or crash recovery. That is fine for temporary files, but not for user uploads or a SQLite database file. A volume is a folder that lives outside the container. {{app}} attaches it to every new container of the service, so the files survive.

## What you need

- A service. See [The service page](./the-service-page.md).
- The folder inside the container where the app stores its files, for example `/app/uploads`.

## Add a volume

1. Open the service and click **Configuration**.
2. In the index, under **Runtime**, click **Volumes**.
3. Click **Add volume**.
4. Fill in the row:
   - **Name**: a short label, for example `uploads`. Lowercase letters, digits and dashes.
   - **Mount path**: where the volume appears inside the container, for example `/app/uploads`.
   - **Size (GiB)**: how much disk to ask for. The default is 1, and the allowed range is 1 to 10,000.
5. Click **Review and save**, **Save revision**, then **Redeploy**.

A service can have up to 16 volumes.

## What you should see

- The **Overview** tab lists the volume under **Volumes**.
- Open the **Terminal** tab and run `df -h /app/uploads` to see the mount. Create a file there, redeploy, and the file is still there.
- The service gets a **Backups** tab for its volumes. See [Backups and restore](./backups-and-restore.md).

## Things to know

- **Permissions.** When a Docker server creates a new volume, {{app}} hands it to the user the app runs as (`10001` by default). On Kubernetes the volume is shared with the app's group. If you point a volume at data that was created by another user, for example restored files, set **Run as user** under **Security** to match. See [Resources and security](./resources-and-security.md).
- **Only named volumes.** You cannot mount a folder of the server, and you cannot mount under `/var/run`, `/run`, `/proc`, `/sys`, `/dev` or `/boot`. This protects the server.
- **Size on Docker and Kubernetes.** On a Kubernetes cluster, the size is the size of the disk claim. On a Docker server, the size is recorded in the service settings, but Docker's local volumes do not enforce it as a quota. Watch the disk of the server under **Monitoring**.
- **One writer at a time.** Rolling, blue-green and canary releases run old and new copies together, so both would write to the volume. Choose **Recreate** for services with volumes. See [Deploy strategies and rollbacks](./deploy-strategies-and-rollbacks.md). Canary releases are refused for services with volumes.
- **Several replicas share the volumes.** Only scale out apps that tolerate it. See [Autoscaling and sleep](./autoscaling-and-sleep.md).
- **Stopping keeps data.** Stop and Start keep the volume. Deleting a service from its **Danger zone** removes the workload but, by default, leaves its volumes on the server. You can see leftovers on the **Docker** page in the left menu.
- **Moving and cloning do not copy data.** See [Move, clone and export](./move-clone-export.md).
- **Back up what matters.** A volume is one disk on one server. See [Backups and restore](./backups-and-restore.md).

## Config files are different

For a small settings file such as `nginx.conf`, use [Config files](./config-files.md) instead. They are read-only and tied to the service settings, and they do not hold your app's data.

## Common problems

- **"Mounting /run/data is not allowed".** The path is under a reserved folder. Pick another path.
- **The app says "permission denied" on the volume.** The files on it belong to a different user than the one the app runs as. Adjust **Run as user**, or fix the owner from the **Terminal** tab if the user has the right.
- **My files are gone after a deploy.** The path does not match the folder where the app writes. The volume must be mounted exactly where the app stores its files.
- **The disk is full.** Raise the disk of the server, or clean up. On Docker the **Size (GiB)** setting does not limit growth.
- **A canary is refused.** Services with volumes cannot use the canary strategy. Use **Recreate** or **Rolling**.
