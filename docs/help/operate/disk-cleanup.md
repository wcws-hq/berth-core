---

title: Free disk space on a server
summary: See what is using the disk on a Docker server, preview a cleanup, run it, and schedule a weekly cleanup so build leftovers do not fill the disk.
order: 180
tags: [disk, cleanup, docker, maintenance]
audience: beginner
---

Docker keeps everything it ever downloaded or built until someone removes it: old images, stopped containers, build leftovers. On a busy server this slowly fills the disk. When the disk is full, deployments fail and databases stop. The Cleanup tab removes the leftovers safely, and tells you honestly how much space that frees.

## What you need

- A Docker server that is **Online**. Cleanup is not offered for Kubernetes, which cleans up after itself.
- Permission to update servers to run or schedule a cleanup. Everyone who can see the server can see the usage.

## Look at the usage

1. Open **Servers and Clusters** and click the server.
2. Open the **Cleanup** tab.
3. The top shows how much disk the container engine uses in total, how much of it is in use, and how much could be reclaimed. Below, one bar per kind (**Images**, **Volumes**, **Containers** and **Build cache**) shows its size. The lighter end of a bar is what a cleanup could free.

Images are the one kind where the number is not exact. Docker images share layers: two builds of the same app may share most of their files, so the space an image frees depends on which other images go with it. {{app}} counts only images that no container uses. The most it could free is shown as "at most about 9.8 GiB". A minimum ("1.2 GiB to 9.8 GiB reclaimable", "at least 1.2 GiB") appears only where Docker reports exactly how much of each image is shared, which is the case on Docker's classic image store. On the containerd image store of recent Docker versions that figure does not say what a removal frees, so {{app}} does not guess: the preview reads "an amount that is not known, at most about 9.8 GiB". The real figure is only known after a cleanup has run (see below).

The **Resources** tab lists the individual containers, images, volumes and networks. Images with no name are shown there too, marked as dangling.

## Clean up now

1. In the **Clean up now** section, tick what you want removed. **Untagged images**, **Dangling images** and **Stopped containers** are ticked for you:
   - **Untagged images**: leftovers from builds that have no name and no container. Safe to remove. These are removed whether or not {{app}} built them, because a build leftover carries no label to tell. Some Docker setups (the containerd image store of recent Docker versions) collect hundreds of them and keep them out of `docker images`, so they can take most of the disk without ever showing in the usual lists.
   - **Dangling images**: untagged images that {{app}} built. They are already covered by **Untagged images**.
   - **Unused images**: images built by {{app}} that no container uses. Images that were pulled from a registry are kept. A service built from git on a single server runs from an image on that server, so the images of older revisions are removed here, and rolling back to one may build it again.
   - **Stopped containers**: exited containers of removed services. The latest revision of a stopped service stays.
   - **Build cache**: the whole build cache of the container engine, including builds that did not come from {{app}}. Only offered on servers that build images. On a shared developer machine, this also clears other tools' cache.
   - **Unused volumes**: volumes that no container uses right now. **Their data is deleted for good.**
2. Click **Preview cleanup**. {{app}} shows exactly what would be removed and how much space it frees. Nothing is deleted yet.
3. Read the preview. If it looks right, click **Run cleanup**.
4. Confirm with **Remove now**. If you ticked **Unused volumes**, you must also type `delete volumes` to confirm.

Safety rules: an image that any container uses, running or stopped, is never removed, and nothing is removed that is younger than one hour. Apart from untagged images, only resources that {{app}} created are touched. The edge proxy and its certificates are never removed. Images are removed one by one without force, so anything that became in use in the meantime is kept and listed as not removed.

> **Warning:** Unused volumes can hold data of a database you stopped but want to bring back. Their data cannot be recovered. Back them up first if you might need them. See [Backups and restore](../apps/backups-and-restore.md).

The cleanup runs on the server. When it finishes it appears in the history below.

## Clean up on a schedule

1. In the **Automatic cleanup** section, click **Set up**. (The empty state reads "No automatic cleanup".)
2. Tick the same kinds of things to remove. **Untagged images**, **Dangling images** and **Stopped containers** are ticked for a new schedule.
3. Choose when to run, using the schedule picker. Times are in UTC.
4. If you ticked **Unused volumes**, confirm that you understand every run deletes the data of volumes that nothing is using at that moment.
5. Leave **Enabled** on, then click **Save schedule**.

A paused schedule keeps its settings but does not run. The section shows what the schedule removes, the next run and the last run. Click **Edit** to change it, or **Remove** to stop all automatic cleanup. History is kept either way.

A schedule saved before **Untagged images** existed keeps working exactly as it was: it does not remove untagged images until you click **Edit** and tick it.

To be told when a cleanup finishes or fails, add the events **Server cleanup finished** and **Server cleanup failed** to a notification rule. See [Get alerts in Slack, email and more](notifications.md).

## The cleanup history

The history table lists each run with its time, state (**Running**, **Succeeded**, **Failed** or **Skipped**), what it removed and how much it **Freed**. The freed figure is measured: {{app}} reads the free space of the disk that holds Docker's data before the run, and again after it. Docker (containerd above all) gives space back in the background for a few seconds after images are removed, so {{app}} reads again every second, for at most ten seconds, until the number stops moving. The disk is found through the system's mount table, so it works for the unprivileged user the agent runs as even though Docker's data folder belongs to root. Other activity on the machine during the run, such as logs or a build, can move the number a little. Runs from before this was measured show "about" and a figure that is an estimate. If the disk cannot be read, the row says "not measured" (or "at least" with a certain minimum) and gives the reason underneath.

## When the control server itself is full

This tab is for your app servers. If the machine that runs {{app}} is full, see [Troubleshooting](troubleshooting.md#disk-is-full).

## What you should see

- After a cleanup, the usage bars shrink and a new row appears in the history with **Succeeded**.
- Your running services are not affected.

## Common problems

- **Preview cleanup is disabled.** The server is offline, or you ticked nothing. Pick at least one item.
- **Build cache cannot be selected.** This server does not build images ("This server does not build images").
- **The preview is empty.** Everything on the disk is either in use or younger than an hour.
- **The disk is still full after a cleanup.** The space may be taken by volumes of running services, container logs, or the operating system. Check the **Resources** tab and `docker system df` on the server. Note that `docker system df` is not reliable on the containerd image store, which is why {{app}} measures the disk itself.
- **The preview says "an amount that is not known".** Docker did not report how much each image shares with the others in a way {{app}} can trust, so only the upper limit is known. The run's **Freed** figure in the history tells the real result.
- **The history says "Not measured".** The agent could not find or read the disk that holds Docker's data. The reason is printed under the figure. The cleanup itself still ran.
