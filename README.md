# Berth

Berth is a self-hosted deployment platform for Docker and Kubernetes. Give it a Git repository or a container image, pick a server, and point a domain at it. Berth handles the build, HTTPS, health checks and rollout.

[Website](https://berth.wcws.net/) · [User guides](https://berth.wcws.net/docs/) · [Contributing](CONTRIBUTING.md)

## Why Berth?

The part of a deployment I worry about is the first few minutes after it goes live. The container started, but are requests getting slower? Are customers seeing errors? How quickly can I get the previous version back?

With Berth, you can send a small share of traffic to a new version first. Set limits for latency and errors, then let the rollout advance or roll back based on what happens to real requests. You can also keep things simple and use a rolling deployment.

Berth runs on infrastructure you control. Start with one Linux server. When you add another, its agent connects back to the control plane over mutual TLS. You don't need to hand Berth an SSH key for every machine.

## Try the open-source version

This repository contains the Apache-licensed core, based on **0.9.6**. The [signed 0.9.6 downloads](https://github.com/wcws-hq/berth-releases/releases/tag/v0.9.6) predate this source release. They are different builds and keep the licence they shipped with. To try the code in this repository, start here.

### Run it on a Mac

You'll need Docker Desktop running, Node.js 24 or newer, and pnpm 10.33.2. Use a development machine, not a Docker host that runs production workloads.

```bash
git clone https://github.com/wcws-hq/berth-core.git
cd berth-core
pnpm install --frozen-lockfile
pnpm stack:up
```

Open the setup link printed in the terminal and create your owner account. Keep that link private. The script finishes enrolling the local agent once you've signed in.

The dashboard runs at <http://127.0.0.1:4100>. For a first deployment, try a static site and give it the domain `hello.localhost`. Once it's running, open <http://hello.localhost:8088>.

Run `pnpm stack:down` to stop the API and agents. Local state lives in `data/`. If you want to try Kubernetes too, install [kind](https://kind.sigs.k8s.io/) and run `pnpm stack:up -- --k8s`.

### Run it on a Linux server

For a build from this checkout, follow the [build and signing guide](docs/RELEASING.md), then the [server installation guide](docs/DEPLOY.md). Start with 2 CPUs, 2 GB of RAM, 20 GB of disk and a DNS name pointing at your server. The control plane uses ports 80 and 443 for web traffic and 4443 for agents.

Before putting real data on the server, read [Backups and recovery](docs/OPERATIONS.md). Keep a separate copy of the master key. A database backup alone won't recover encrypted credentials.

## What you can run

- **Applications:** Build from a Dockerfile, deploy a static site, or pull an image from a registry. Create a preview for a pull request and follow its logs in the dashboard.
- **Databases:** Run PostgreSQL, MySQL, MariaDB, MongoDB or Redis. Schedule backups and restore them when you need to.
- **Background work:** Run scheduled jobs and get notified when a job or deployment fails.
- **Monitoring:** Check uptime and certificate expiry, scan running images for known vulnerabilities, and publish a status page.

## Inside the repository

| Directory                | What's there                                           |
| ------------------------ | ------------------------------------------------------ |
| [apps/api](apps/api)     | Control plane, deployment engine and agent gateway     |
| [apps/agent](apps/agent) | Builds, backups and workload operations on each server |
| [apps/web](apps/web)     | React dashboard                                        |
| [apps/cli](apps/cli)     | Administration and recovery commands                   |
| [packages](packages)     | Shared types, database, runtime drivers and templates  |
| [deploy](deploy)         | Docker images, Compose files and installers            |

The [architecture guide](docs/ARCHITECTURE.md) explains how the pieces fit together. The [threat model](docs/THREAT-MODEL.md) covers what the platform protects and which risks remain.

## Contributing

If something breaks, [open an issue](https://github.com/wcws-hq/berth-core/issues) with the version, runtime and steps to reproduce it. A small example that fails on a clean install is especially useful. Please remove credentials, private URLs and customer data first.

For security concerns, follow the [private reporting instructions](CONTRIBUTING.md#reporting-a-problem). For code changes, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

Berth core is licensed under [Apache 2.0](LICENSE). You can modify it, redistribute it and run it commercially, including as a hosted service. You don't need a paid licence to run the core.

The [separate commercial terms](LICENSE_PROPRIETARY) apply only to original material in directories named `proprietary`. This snapshot contains no such directories. Third-party software keeps its own terms. See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md).
