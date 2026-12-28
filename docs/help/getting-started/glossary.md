---

title: Glossary
summary: Look up any technical word used in the guides and get one plain sentence that explains it.
order: 130
tags: [glossary, reference, terms]
audience: beginner
---

This is an alphabetical list of the words you will meet in {{app}} and in these guides. Each one gets a single plain sentence. If a word you read elsewhere is missing, the [concepts](concepts.md) page explains the main ones in more detail.

## A

- **A record**: a DNS entry that says "this name lives at this IPv4 address".
- **AAAA record**: the same as an A record, but for an IPv6 address.
- **ACME**: the standard way a server asks a certificate authority such as Let's Encrypt for an HTTPS certificate and renews it.
- **ACME contact email**: the address that receives certificate expiry notices, set in **Settings** under **Policy**.
- **Agent**: the small program on each server that connects out to {{app}} and carries out its signed commands.
- **API**: the way programs talk to {{app}} instead of a person clicking in the dashboard.
- **API key**: a secret code that lets a script or tool use the {{app}} API with a limited set of permissions.
- **Audit log**: a permanent record of who did what and when, which cannot be edited afterwards.
- **Autoscaling**: letting {{app}} add or remove running copies of a service when CPU, memory or traffic rises or falls.

## B

- **Backup**: a saved copy of data (a database, a volume or the platform itself) that you can restore later.
- **Backup destination**: the place backups are sent, such as a folder on the server or S3-compatible storage.
- **Basic auth**: a simple username and password prompt that you can put in front of a web page.
- **Beta channel**: the update stream that gets new releases earlier than the stable channel.
- **Blue/green deploy**: a way to start a full new copy of the app, switch visitors over when it is healthy, then stop the old copy.
- **Branding**: the product name, logo and colors shown in the dashboard.
- **Bucket**: a named container for files in S3-compatible storage.
- **Build**: turning your source code into a container image that can run.

## C

- **Canary deploy**: a way to send a small share of visitors to the new version first and only promote it if it behaves.
- **Certificate**: a small file that proves a website is really yours and lets browsers use HTTPS with it.
- **Certificate authority**: an organization, such as Let's Encrypt, that issues certificates.
- **Channel**: the update stream your installation follows, either stable or beta.
- **Checksum**: a short fingerprint of a file that changes if the file changes, used to detect damaged downloads.
- **Cloudflare**: a company that provides DNS and a web proxy service, and can be used to prove domain ownership for certificates.
- **Cluster**: a group of machines managed together, as in a Kubernetes cluster.
- **CNAME record**: a DNS entry that makes one name an alias for another name.
- **Command palette**: the search box that opens with Cmd+K or Ctrl+K and jumps to pages and actions.
- **Compose file**: a text file that describes several containers that run together, used by Docker Compose.
- **Config file**: a file such as a web server setting that {{app}} places inside your container.
- **Container**: a sealed box that holds one program and everything it needs to run.
- **Control server**: the server where {{app}} itself is installed.
- **Cron**: a short code that describes a repeating time, such as "every night at 3".

## D

- **Database**: an organized store of data that apps read and write, such as Postgres or MySQL.
- **Deploy strategy**: the method used to replace the old version with the new one (rolling, blue/green or canary).
- **Deployment**: one attempt to put a revision of a service live.
- **DNS**: the internet's phone book, which turns names like `app.example.com` into IP addresses.
- **DNS challenge**: a way to prove you own a domain by adding a special record at your DNS provider.
- **DNS provider**: the company where you manage your domain's DNS records.
- **Docker**: the software that runs containers on a Linux server.
- **Docker server**: a Linux machine with Docker that {{app}} uses to run your apps.
- **Dockerfile**: a recipe file that tells Docker how to build an image from your source code.
- **Domain**: the web address people type, such as `app.example.com`.

## E

- **Edge proxy**: the front door on a server that receives web visitors and sends them to the right app.
- **Environment**: a separate copy of a project, such as production or staging, with its own services and secrets.
- **Environment variable**: a named setting passed to an app when it starts, such as `PORT=8080`.
- **Exposure**: whether a service is reachable from outside (Public) or only from other services in the same environment (Internal).

## F

- **Firewall**: a filter that decides which ports on a server can be reached from the network.

## G

- **Gateway**: the part of {{app}} that agents connect to, on port 4443.
- **Git**: a tool that stores the history of your source code.
- **Git provider**: a website that hosts git repositories, such as GitHub, GitLab, Gitea or Bitbucket.

## H

- **Health check**: a test that {{app}} runs against your app to decide whether it is working.
- **Health gate**: how long a new version must stay healthy before it is accepted.
- **HTTP**: the plain, unencrypted way browsers talk to websites.
- **HTTPS**: HTTP protected by encryption, shown as a padlock in the browser.

## I

- **Image**: a packaged, ready-to-run copy of an app that containers are started from.
- **Incident**: a recorded period when an uptime check was failing.
- **Ingress**: the Kubernetes object that routes outside web traffic to a service.
- **IP address**: the number that identifies a machine on a network, such as `203.0.113.25`.

## J

- **Join token**: a one-time code that lets a new server enroll with {{app}}, valid for 15 minutes.

## K

- **Kubeconfig**: a file that tells a tool how to log in to a Kubernetes cluster.
- **Kubernetes**: a system for running containers across many machines.

## L

- **Let's Encrypt**: a free certificate authority that {{app}} uses for HTTPS certificates.
- **Log**: the running text output of an app or a build, used to see what happened.

## M

- **Maintenance window**: a planned time when an uptime check should not count failures.
- **Manifest**: the signed release file that lists the files and version of an update.
- **Master key**: the secret file that encrypts every stored secret, which must be backed up.
- **Member**: a person who has been added to your organization.
- **Metrics**: numbers over time, such as CPU, memory and network use.
- **Migration**: a change to the shape of the database that runs automatically during an update.
- **mTLS**: a connection where both sides prove who they are with certificates, used between the agent and {{app}}.

## N

- **Namespace**: a named area inside a Kubernetes cluster that keeps things separate.
- **Nixpacks**: a tool that builds an image from your source code without a Dockerfile.
- **Node**: another word for a server or cluster that runs your apps.
- **Notification**: a message that {{app}} sends to you when something happens, such as a failed deploy.

## O

- **OIDC**: OpenID Connect, a standard that lets people sign in with an account from another system.
- **Organization**: your team space, which holds all projects, members and servers.
- **Owner**: the first account, which has every permission and cannot be locked out.

## P

- **Passkey**: a sign-in method that uses your fingerprint, face or a security key instead of a password.
- **Path**: the part of a web address after the domain, such as `/blog`.
- **Pod**: the smallest unit that Kubernetes runs, usually one container.
- **Policy**: organization-wide rules, such as which registries are allowed.
- **Port**: a numbered door on a server that a program listens on.
- **Preview deployment**: a temporary copy of an app made from a pull request so you can test a change.
- **Project**: a group of environments and services that belong to one product.
- **Proxy**: a program that receives requests and passes them on to another program.
- **Prune**: removing unused containers, images and volumes to free disk space.
- **Pull request**: a proposed change to code on a git provider, waiting for review.

## R

- **Recovery codes**: single-use codes that let you sign in if you lose your authenticator app.
- **Redirect**: an instruction that sends a visitor from one web address to another.
- **Registry**: a service that stores container images, such as Docker Hub.
- **Replica**: one running copy of a service.
- **Repository**: a folder of source code tracked by git.
- **Revision**: a saved, numbered, unchangeable version of a service's settings.
- **Revoke**: to cancel a certificate or token so it can no longer be used.
- **Role**: a named set of permissions that you give to members.
- **Rollback**: going back to an earlier revision after a bad deploy.
- **Rolling update**: replacing the running copies one at a time so the app stays available.
- **Runtime**: the kind of target a server is, either Docker or Kubernetes.

## S

- **S3-compatible storage**: file storage that speaks the Amazon S3 protocol, used for backups.
- **Scale to zero**: putting an idle service to sleep and waking it on the first request (Docker servers only).
- **Schedule**: a command that {{app}} runs inside a service at set times.
- **Secret**: a private value, such as a password, stored encrypted and given to a service when it starts.
- **Server**: a machine that runs your apps. In the dashboard it appears under **Servers and Clusters**.
- **Service**: one running piece of software, such as a website or an API.
- **Setup link**: the one-time link printed by the installer that creates the owner account.
- **Single sign-on (SSO)**: signing in to {{app}} with your company login.
- **Slug**: a short lowercase name made from a longer one, such as `halloran-supply`.
- **SSH**: a secure way to log in to a server from your own computer and type commands.
- **Stable channel**: the update stream that gets tested releases.
- **Stack**: a group of containers deployed together from one Compose file.
- **Staging**: an environment where changes are tested before they reach production.
- **Status page**: a public page that shows whether your services are up.
- **systemd**: the part of Linux that starts and keeps programs running in the background.

## T

- **Tarball**: a single file (ending in `.tar.gz`) that holds a folder of files, used for release packages.
- **TCP**: the basic kind of network connection that most apps use.
- **Template**: a ready-made recipe for installing popular software with one form.
- **TLS**: the encryption that HTTPS uses.
- **Traefik**: the open source proxy that {{app}} uses as its edge proxy and front door.
- **Two-factor authentication**: a second step at sign-in, such as a code from an authenticator app.

## U

- **Uptime check**: a test that visits a site or port on a timer and records whether it answered.

## V

- **Volume**: a folder that keeps an app's files between restarts and deploys.

## W

- **Webhook**: a message that one system sends to another when something happens, such as a git push.
- **Wildcard domain**: a name such as `*.example.com` that matches every subdomain.

## Z

- **Zip upload**: deploying an app by uploading a `.zip` or `.tar.gz` file of your project.
