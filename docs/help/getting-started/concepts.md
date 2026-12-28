---

title: Concepts
summary: Learn the handful of words {{app}} uses (project, environment, service, server, revision, deployment, domain, secret) and how they fit together.
order: 30
tags: [concepts, basics]
audience: beginner
---

{{app}} uses a small set of words over and over. Once you know them, every page in the dashboard makes sense. This page explains each one and then shows how they fit together.

## The picture

```text
Organization: Halloran Supply
 |
 +-- Project: Storefront                 (one product)
 |    |
 |    +-- Environment: production        (a separate copy: live)
 |    |    +-- Service: storefront-api   --> runs on Server: edge-frankfurt-1
 |    |    |     Revisions: #1, #2, #3
 |    |    |     Deployments: one for each time you pressed Deploy
 |    |    |     Domain: shop.example.com
 |    |    |     Secret: DATABASE_PASSWORD
 |    |    +-- Service: storefront-worker
 |    |
 |    +-- Environment: staging           (a separate copy: for testing)
 |         +-- Service: storefront-api
 |
 +-- Servers: edge-frankfurt-1, edge-paris-1   (shared by every project)
```

Read it from the top. An organization holds projects. A project holds environments. An environment holds services. Servers sit beside all of this, because any service can run on any server you have connected.

## The words

### Organization

Your company or team. Everything in {{app}} lives inside one organization: its projects, members and servers. You create it during [first login](first-login.md), and the owner can invite other people.

### Project

A **project** groups everything that belongs to one product. For example, a web shop called Storefront might have a project with a website, an API and a background worker. A project is only a folder. It does not run anything by itself.

### Environment

An **environment** is a separate copy of a project, for example `production` (what customers use) and `staging` (where you test changes first). Each environment has its own services, its own settings and its own secrets, so a mistake in staging cannot touch production.

### Service

A **service** is one running piece of software: a website, an API, a worker, a database. You describe it once (what to run, how much memory it gets, which port it listens on) and {{app}} keeps it running. This is the thing most people mean by "my app".

### Server (also called a node)

A **server** is a machine that runs your services. In the dashboard it is on the page called **Servers and Clusters**. Behind the scenes it is also called a **node**. A server can be a normal Linux machine with Docker, or a Kubernetes cluster. Each server runs an **agent** that takes orders from {{app}}.

### Revision

Every time you save a change to a service's settings, {{app}} stores a new numbered **revision**: #1, #2, #3 and so on. A revision never changes after it is saved. This makes it easy to see what changed (the **Revisions** tab shows a comparison) and to go back to an older one.

### Deployment

A **deployment** is one attempt to put a revision live. It goes through steps such as Queued, Building, Deploying and Health check, and ends as Succeeded, Failed or Rolled back. The **Deployments** page lists every attempt with its log.

The difference matters: a revision is the recipe, and a deployment is the act of cooking it.

### Domain

A **domain** is the web address people type, such as `shop.example.com`. You attach domains to a service. {{app}} then makes the server answer for that name and gets an HTTPS certificate for it. You must also create a DNS record that points the name at your server: see [Add a domain](add-a-domain.md).

### Secret

A **secret** is a value that must stay private, such as a database password or an API key. {{app}} stores secrets encrypted and hands them to your service as environment variables when it starts. Plain environment variables are visible to anyone who can read the service. Secrets are not. See [Environment variables and secrets](../apps/environment-variables-and-secrets.md).

## Other words you will meet

- **Agent**: the small program on each server that follows orders from {{app}}.
- **Edge proxy**: the front door on each server that sends visitors to the right app.
- **Template**: a ready-made recipe for popular software, found under **Templates**.
- **Registry**: a place that stores container images, such as Docker Hub.
- **Health check**: a test {{app}} runs against your app to decide whether it is working.

The [glossary](glossary.md) lists every term used in these guides.

## What to read next

[What you need](requirements.md) lists what to prepare before you install.
