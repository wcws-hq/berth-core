---

title: Resources and security
summary: Set how much CPU and memory a service may use, and understand the safety rules every container runs under.
order: 140
tags: [resources, cpu, memory, security, replicas]
audience: intermediate
---

Every container on a shared server needs limits, so one busy app cannot starve the others. It also needs safety rules, so a bug in one app cannot take over the server. {{app}} applies both by default. This guide shows how to change them when your app needs more room or a different user.

## What you need

- A service. See [The service page](./the-service-page.md).
- Permission to update services.

## Set CPU and memory

1. Open the service and click **Configuration**.
2. In the index on the left, under **Runtime**, click **Resources**.
3. Click a size, or type your own numbers:

   | Preset | CPU                        | Memory   |
   | ------ | -------------------------- | -------- |
   | Small  | 250 millicores (0.25 vCPU) | 256 MiB  |
   | Medium | 500 millicores (0.5 vCPU)  | 512 MiB  |
   | Large  | 1000 millicores (1 vCPU)   | 1024 MiB |
   | XL     | 2000 millicores (2 vCPU)   | 4096 MiB |

4. Click **Review and save**, **Save revision**, then **Redeploy**.

A millicore is one thousandth of a CPU core, so 500 means half a core. The default is Medium. CPU can be set from 50 to 64,000 millicores and memory from 32 to 262,144 MiB.

These are hard limits per replica (copy of your app):

- A container that goes over its **memory** limit is killed by the system. If your app keeps dying with no error in the logs, raise the memory.
- A container that goes over its **CPU** limit is slowed down, not stopped.

The **Metrics** tab shows real use, so you can size from facts. See [Logs, metrics and terminal](./logs-metrics-and-terminal.md).

## Replicas

**Replicas** is how many copies of your app run. Set it under **Placement**. A value of `0` keeps the definition but runs nothing. The maximum is 50, or lower if your organization sets a limit under **Settings**, **Policy**, **Runtime hardening** (**Maximum replicas**). To let {{app}} change the count by itself, see [Autoscaling and sleep](./autoscaling-and-sleep.md).

> **Warning:** If the service has volumes, several replicas share them. Only run more than one copy when the app can handle that, for example because it uses a database for its data.

## The default safety rules

Without any setting from you, a container:

- runs as a normal user (id `10001`), not as root
- cannot gain extra privileges
- starts with every extra Linux power (capability) removed
- cannot mount folders from the server, the Docker socket, or system folders like `/proc`, `/sys` and `/dev`

This is called the **Restricted** profile. It keeps one compromised app from reaching the server. It also means some images do not start as they are.

## Change the security settings

Open **Configuration**, then **Safety**, **Security**.

- **Run as user (uid)** and **Run as group (gid)**: the numeric user the app runs as. Change them when an image expects a specific user, for example `999` for the official PostgreSQL image. Values are 1 to 65535. Root (0) is not allowed.
- **Read-only root filesystem**: only mounted volumes are writable. This is safer, but breaks apps that write to their own folders.
- **Pod security profile**: **Restricted** is the default. **Baseline** is looser and is needed only to add capabilities. It must be allowed by the organization policy (**Settings**, **Policy**, **Allow the baseline security profile**) and by the environment (set when the environment is created or edited).
- **Added capabilities**: add back only what the process really needs, for example `NET_BIND_SERVICE` to bind a port below 1024. The others you can pick are `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE` and `FOWNER`. Capabilities need the Baseline profile.

Prefer fixing the image over loosening the rules. For example, listen on `8080` instead of `80`, and make files owned by the user the app runs as.

## Advanced settings

Open **Configuration**, then **Advanced**. Most services never need these.

- **Start command**: **Command**, **Arguments** and **Working directory**. Leave them empty to use what the image defines. One argument per line, with no shell quoting.
- **User**: a numeric user id, or `uid:gid`, for example `1000:1000`. A bare user id takes the group from the Security section. Names such as `root` are not accepted. The Restricted profile refuses user or group `0` here as it does in the Security section.
- **Hostname**: the name the container sees for itself, one lowercase DNS label. Empty keeps the container name.
- **Release command**: a command that runs once before each deployment gets traffic, for example a database migration. See [Deploy strategies and rollbacks](./deploy-strategies-and-rollbacks.md). Docker servers only.
- **Restart policy**: what the engine does when the container exits. **Unless stopped** is the default and what services did before this setting existed. **Always**, **On failure** and **Never** are the others. Kubernetes servers only support **Always** and **Unless stopped**, because a deployment always restarts its pods.
- **Process limits**: Linux limits such as `nofile` (open files), `nproc` (processes) or `core` (core dump size). Each limit has a soft and a hard value, and the soft value cannot be above the hard value. Each name can be set once, up to 16 limits. Docker servers only.
- **Extra networks**: existing Docker networks the service joins next to its environment network. This is off until an organization owner turns on **Allow extra networks** under **Settings**, **Policy**. Names that start with `wcws-`, and the `bridge`, `host` and `none` networks, can never be joined, so a service cannot reach another environment's network. The network must already exist on the server. Docker servers only.

Changing any of these replaces the running containers on the next deploy.

## What you should see

- **Overview** shows your sizes under **Resources**, and the Security row under **Safety**.
- **Metrics** shows memory and CPU staying below the limits you set.

## Common problems

- **The container stops with "Permission denied".** The app tries to write somewhere its user cannot. Make that folder writable for the user, use a volume (see [Volumes](./volumes.md)), or set **Run as user** to the user that owns the files.
- **"Capability ... requires the baseline profile".** Switch **Pod security profile** to **Baseline**, if your policy allows it.
- **"The baseline pod security profile is disabled by policy".** Ask an admin to turn it on under **Settings**, **Policy**.
- **"Replicas ... exceeds the limit".** Lower the number, or ask an admin to raise **Maximum replicas**.
- **The app is slow under load.** Check **Metrics**. High CPU means raise CPU or add replicas.
