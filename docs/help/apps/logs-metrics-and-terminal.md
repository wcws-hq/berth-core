---

title: Logs, metrics and terminal
summary: See what your app prints, how much CPU and memory it uses, who visits it, and open a shell inside the running container.
order: 200
tags: [logs, metrics, terminal, debugging, requests]
audience: beginner
---

When something is wrong with your app, or you want to know how it is doing, four tabs on the service page tell you. {{app}} streams them live from your server. **Logs** show what the app prints. **Metrics** show how hard the server works to run it. **Requests** show the web traffic that reached it. **Terminal** opens a command line inside the running container.

## What you need

- A service that has been deployed. The tabs fill in once it runs on an online server.
- Permissions: `logs:read` for logs, and `terminal:exec` for the terminal. If you see "You do not have access", ask an organization admin. See [Users, roles and SSO](../operate/users-roles-and-sso.md).

## Read the logs

1. Open the service and click the **Logs** tab.
2. The status line says **Connecting**, then **Streaming live from the node**. New lines appear at the bottom as the app writes them, and the view follows the end while you are at the bottom. Scroll up to read; **Jump to latest** brings you back.
3. Each row has a coloured bar on the left (blue for info, orange for warning, red for error, grey for debug), the time the container wrote the line in your own language and time zone with seconds, a small pill with the level, and the message. Warnings and errors have a faint tint. Long lines wrap, and the lines of a stack trace stay together with the error above them. Colour codes the app prints are shown in colour.
4. **Select a container to view logs** lists every container of the service with its short id, its state (for example `running`) and how long it has been up. The previous container of the service is listed too while it is still on the server, so you can read a crash that a deploy replaced. The default is **All containers, merged**.
5. **Limit to** sets how many lines to keep: 100, 200 (the default), 500, 1,000 or 5,000. The oldest lines drop first.
6. **Time range** reads only lines from the last 5 minutes, 30 minutes, 1 hour, 6 hours or 24 hours, or **All time**.
7. **Log type** shows one level only: info, warning, error or debug. The level is worked out for each line from a JSON `level`, a `level=` value, or a word such as `ERROR`, `WARN`, `INFO` or `DEBUG`. A line with none of these counts as info, or as an error when it came from the error output. A web server's status code such as 404 is not a level.
8. **Search logs...** keeps the rows that contain your text, ignoring case, marks the matches and shows how many there are.
9. **Pause** stops the view where it is while new lines keep arriving; a **N new lines** button, or **Resume**, catches up. **Copy** puts the rows you see on the clipboard as plain text with times and levels. **Download logs** saves them as `<service>-<container>-<date and time>.log`. **Clear logs** hides the older lines for everyone (see below). On a narrow screen the buttons shrink to icons.
10. **Raw** swaps the rows for plain monospaced text with no bars, times or pills, as the app wrote it. {{app}} remembers the choice in your browser.

Times come from the container engine, so they are the real time of each line. A server whose agent is older than this release sends no times: rows then show when the line arrived, and the container list shows only **All containers, merged**. Update the agent to get both. See [Docker servers](../operate/docker-servers.md).

Logs are whatever your app writes to its standard output and error. If the app writes only to a file inside the container, nothing shows here. Configure the app to log to the console.

Lines come straight from the server's container engine, so lines the engine no longer keeps cannot be shown. For a record that lasts, ship logs to a log service from inside your app.

Build output for Git and zip deployments is not here. It lives on the deployment: open the **Deployments** tab, click a deployment and read the **Deployment log**.

## Read the logs of any service from the left menu

You do not have to open a service first. The **Logs** item in the left menu, under **Observe**, opens one page for every app and database you can see.

1. Click **Logs** in the left menu.
2. Use the **Service** menu at the top. It lists your apps and databases under their project and environment, for example **Shop / Production**, with a coloured dot for their state. Type in the search box to narrow it down by service, project or environment, then pick one.
3. The logs of that service stream in below with the same viewer as the **Logs** tab: container picker, limit, time range, log type, search, pause, copy, download and raw. **Open service** next to the menu takes you to the service page.

The address of the page remembers your choice (`/logs?service=` followed by the service ID), so you can bookmark it, share it with a teammate who has access, or reload the page and land on the same logs. With no choice in the address, the page opens the first running service.

If the service is not running, the page says so above the logs. A stopped service, or one whose latest deployment failed, still shows the history its server keeps, if there is any. A service that was never deployed has no output yet, so the page only says that. If you have no apps or databases yet, the page offers **New app or database**.

Reading logs needs the `logs:read` permission. Without it the page says "You do not have access to this".

### What Clear logs does

**Clear logs** (shown to people who can change the service) hides the older lines for everyone:

- It asks first: "Clear the logs for everyone?" Confirm with **Clear logs**.
- {{app}} remembers the time of the clear. From then on, every viewer of this service, you, your teammates and the Logs page in the left menu, only asks the server for lines newer than that time. Reloading the page or changing a filter does not bring the old lines back.
- With a container chosen in the picker, only that container is cleared. With **All containers, merged**, the whole service is cleared. Clearing again moves the time forward. A clear never reaches further back than the **Time range** you chose, and a **Time range** never reaches further back than a clear.
- A line under the filters says "Logs before 9:41 AM were cleared by Ada." **Show cleared logs** brings the older lines back for you, in this view only. It is not remembered, and it does not undo the clear for anyone else. People without permission to change the service see that line but not the button. **Copy** and **Download logs** follow what is on screen, so they leave cleared lines out too.
- The clear is written to the audit log as `service.logs_clear`, with the service and the container, and nothing else.

What it does not do: it does not delete anything. The container's own log file stays on the server until the container is replaced, for example by a deploy, and the **Show cleared logs** switch can read it until then. It is a hiding line, not an erase, because {{app}} is not allowed to rewrite log files on your server. A server whose agent is older than 0.5.7 ignores the start time, so a clear has no effect on what it sends: update the agent. Output that other people already have open on their screen disappears the next time their view reloads.

## Watch the metrics

1. Click the **Metrics** tab.
2. Pick a time range at the top: **1 hour**, **6 hours**, **24 hours** or **7 days**.
3. Read the charts: **CPU**, **Memory** and **Network** (data received and sent). They are summed over all replicas. A marker line shows when the number of replicas changed.

The agent on your server samples the numbers every few seconds. Gaps mean the service was stopped or the server was offline.

Use this to size your service. If memory stays close to its limit, raise it under [Resources and security](./resources-and-security.md). If CPU is flat at the limit, raise the CPU or add replicas. With scaling on, **Scaling activity** below the charts lists each decision and its reason. See [Autoscaling and sleep](./autoscaling-and-sleep.md).

For all servers at once, use **Monitoring** in the left menu. See [Monitoring and requests](../operate/monitoring-and-requests.md).

## See the traffic

1. Click the **Requests** tab.
2. At the top you see **Requests**, **Error rate (5xx)**, **Latency p50**, **Latency p95** and the amount of data **Sent**. A p95 of 300 ms means 95 out of 100 requests finished in 300 ms or less.
3. The charts show **Requests per minute**, **Error rate**, **Latency** and **Status classes**.
4. Under **Recent requests**, use **Filter by path** to find a page.

The proxy records the path of each request, never the query string or headers. Requests only appear for services with a domain, because they pass through the edge proxy.

## Open a terminal

The terminal is a real shell inside one of your service's containers. It is useful for looking around, running a one-off command, or testing a script before you schedule it.

1. Click the **Terminal** tab.
2. Read the notice. Each session is recorded in the audit log with who opened it, when, and for which service.
3. Click **Open terminal**. The status moves from **Connecting** to **Connected**, and shows the shell, usually `/bin/sh`, or `/bin/bash` when there is no `sh`.
4. Type commands, for example `ls /app`, `env`, or `cat /etc/os-release`.
5. When you are done, click **Disconnect**. After a session ends, click **Open a new session** to start again.

Good to know:

- The service must be running on an online server.
- The terminal is privileged access. Changes you make there are not part of any revision, and they disappear when the container is replaced on the next deploy.
- A minimal image may have no shell at all, and then the session fails. Use logs instead.
- Sessions close after 15 minutes without typing, and after 60 minutes in total.
- You are the container user (id `10001` by default), not root. See [Resources and security](./resources-and-security.md).

## What you should see

- Logs: a stream of lines from your app, with the newest at the bottom.
- Metrics: lines in the CPU and memory charts that fill in over time.
- Terminal: a prompt like `$` where you can type, with **Connected** in the status line.

## Common problems

- **Logs are empty.** The app may not have started yet, or it logs to a file. Check the state in the header and the build log on **Deployments**.
- **"Disconnected" in Logs.** The connection to the server dropped. Reload the tab. If the server is offline, the header says **Node offline**.
- **The Terminal button does nothing or the session fails.** The service is stopped, the server is offline, or the image has no shell.
- **Metrics charts are empty.** Charts fill in shortly after a server connects. Check that the server is online.
- **Requests shows nothing.** The service has no domain, or no visitor has come yet.
- **The Logs page in the left menu says the service in the link does not exist.** The service was deleted, or it belongs to another organization. The page shows the first running service instead. Pick the one you want from the **Service** menu.
