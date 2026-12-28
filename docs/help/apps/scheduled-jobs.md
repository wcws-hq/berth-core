---

title: Scheduled jobs
summary: Run a command inside your service on a timer, such as a nightly cleanup, and read the result of every run.
order: 190
tags: [schedule, cron, jobs, automation]
audience: beginner
---

Many apps need a chore done at a set time: clear old files every night, send a daily digest, rebuild a cache each hour. A scheduled job runs a command inside your service's container on a timer, and {{app}} keeps the result and output of every run so you can see what happened.

The timer uses a format called cron. You usually do not need to write it by hand, because the form has a picker.

## What you need

- A service that is deployed and running. The command runs inside its running container, not on the server itself. See [Deploy from a container image](./deploy-from-an-image.md).
- A command your container can run, for example a script that ships with your app.
- The terminal permission (owners have it by default). A schedule runs a command inside the service, so creating one, changing its command and running it by hand need it in addition to the schedule permissions.

## Create a nightly job

This example runs a cleanup script every night at 02:30 UTC.

1. Open the service and click the **Schedules** tab.
2. Click **New schedule**.
3. For **Name**, enter `Nightly cleanup`.
4. Set the timing. Under **Frequency**, choose **Every day**, then set **Hour (UTC)** to `02` and **Minute** to `30`. All times are UTC (the world standard time), not your local time.
5. Choose how the command runs:
   - **Shell command**: type a line such as `node scripts/cleanup.js --older-than 30d`. It runs through `/bin/sh`, so pipes, `&&` and `$VARIABLES` work.
   - **Argument list**: type one argument per line. The first line is the program. It runs directly, with no shell, so quotes, pipes and `$VARIABLES` are passed as plain text.

   ```text
   node
   scripts/cleanup.js
   --older-than
   30d
   ```

6. Set **Timeout**, in seconds. The default is 300 and the allowed range is 1 to 3600. A run that takes longer is stopped and marked failed.
7. Leave **Enabled** on, and click **Create schedule**.

## The timing choices

- **Every hour**, **Every day**, **Every week**, **Every month**: pick the minute, hour, weekday or day of month.
- **Custom cron**: type five fields, separated by spaces: minute, hour, day of month, month, day of week. For example `*/15 * * * *` runs every 15 minutes, and `0 6 * * 1` runs at 06:00 UTC on Mondays.

## Run it now and watch it

1. On the **Schedules** tab, find your schedule. It shows when it will run next and how the last run went.
2. Click **Run now** to test it right away.
3. Under the runs list, click a run. A side panel opens, titled **Run of Nightly cleanup**, with **Duration**, **Exit code** and the **Output**. An exit code of `0` means the command succeeded. Use **Copy output** to copy the text. The output is shown only to people who hold the terminal permission; everyone else sees the status, times and exit code.

Use the pause switch on a schedule to stop it without deleting it, and the same switch to resume it. Use the **Edit** and **Delete** icons on its row to change or remove it. Deleting also removes its run history.

## See all schedules

Click **Schedules** in the left menu, under **Infrastructure**, to see every schedule of every service, with **Last run**, **Next run** and **Enabled**, and a **Recent runs** list you can filter by status. Adding and changing a schedule is done from its service's **Schedules** tab.

## What you should see

- A new run appears in the list every time the schedule fires, with a status, start time and duration.
- The output shows what your command printed, up to 64 KiB. Secrets known to {{app}} are scrubbed from the output.

## How it behaves

- A run that was due while the {{app}} server was down is recorded as skipped. It is not replayed afterwards.
- A firing is skipped while the previous run is still running, or while the service is stopped. The tab shows a note: "This service is stopped. Scheduled runs and Run now are skipped until it is started again."
- Run history is capped at 50 runs per schedule.
- If a run fails, {{app}} can send a `schedule.failed` notice. Set up a rule under [Notifications](../operate/notifications.md).
- Only a limited number of commands may run at once in one container, so a very long job can make the next one wait or skip.

> **Warning:** The command is stored exactly as you type it. Do not put passwords in it. Read them from environment variables instead. See [Environment variables and secrets](./environment-variables-and-secrets.md).

## Common problems

- **The run fails with "not found".** The program or script is not in the container. Open the **Terminal** tab and try the command by hand. See [Logs, metrics and terminal](./logs-metrics-and-terminal.md).
- **A run is marked failed after the timeout.** Raise **Timeout**, or make the job faster.
- **Nothing runs at the time I expected.** Times are UTC. Convert from your time zone.
- **The command works in the terminal but not in a schedule.** A shell command goes through `/bin/sh`. If your image has no `sh`, use an **Argument list** instead.
- **"To create a schedule you need the terminal permission".** A schedule runs a command inside the service, like the Terminal tab, so creating one, changing its command and running it by hand need the terminal permission, which only owners have by default. Other roles can still rename a schedule, change its timing and pause it, and they see the status, times and exit code of each run but not its output. Ask an owner to create or run it, or give a custom role the terminal permission.
