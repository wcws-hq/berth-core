---

title: Deploy from a zip file
summary: Upload a zip or tar.gz of your project and let {{app}} build and run it, without a Git repository.
order: 40
tags: [deploy, upload, zip, build]
audience: beginner
---

No Git repository? You can drop a `.zip` or `.tar.gz` archive of your project into {{app}}. It is built the same way as a Git source, using a Dockerfile, Nixpacks or as a static site. This is handy for a quick demo, a static website exported from a design tool, or code that is not in version control yet.

## What you need

- An archive of your project in `.zip` or `.tar.gz` format, up to 200 MiB. The files should include a `Dockerfile`, a `package.json` or an `index.html` at the top level (or inside a single top folder).
- A server that can build, and a build registry only if the app runs on a different server than the one that builds it, or on Kubernetes. See the requirements in [Deploy from a Git repository](./deploy-from-git.md).

> **Warning:** Builds are not sandboxed beyond the container engine. Only upload code you trust.

## Make the archive

On a Mac or Linux machine, from the folder that holds your project:

```bash
zip -r storefront-web.zip . -x "node_modules/*" ".git/*"
```

Leave out `node_modules` and `.git`. They make the file huge and the build installs dependencies again anyway.

## Create the service

1. Open your project and environment. In the **Apps** list, click **New app**, then **Full service form**.
2. On **Source**, type a **Service name**, for example `storefront-web`.
3. Choose **Upload**.
4. Drop your archive onto the box that says "Drop a .zip or .tar.gz here", or click **choose a file**. A progress bar shows the upload, and you can click **Cancel** to stop it.
5. When the upload finishes, {{app}} shows what it found: how many entries the archive has, and whether it found a `Dockerfile`, `package.json` or `index.html`. It also lists the files.
6. Check **Root directory**. If everything sits inside one folder in the archive, {{app}} fills this in for you. Otherwise leave it as `.`.
7. Under **Build with**, choose **Dockerfile**, **Nixpacks (detects the language)** or **Static site**. For a plain website, choose **Static site** and set **Publish directory** (for example `.` or `dist`). The static web server listens on port `8080`.
8. Continue through the steps as for any service: pick the server, add the port (`8080` for a static site), add a domain, then click **Create service**.
9. On the service page, click **Deploy**.

## What you should see

The **Deployments** tab shows a build that starts with a line saying the uploaded archive is being built on your server. Then the usual steps follow until **Succeeded**. Your site answers on the domain you added.

## Update the site

1. Open the service, click **Configuration**, and go to the **Source** section.
2. Drop the new archive into the upload box. A replacement keeps the build options you already chose.
3. Click **Review and save**, then **Save revision**, then **Redeploy**.

Each revision keeps pointing at the exact archive it was built from, so rolling back to an older revision builds the older archive again, as long as that archive still exists.

## Manage stored archives

Go to **Settings**, then **Uploads** to see every archive, with its size, number of entries and which service uses it. You can delete an archive here, but not while a service still builds from it.

Archives that no service uses are removed after 24 hours. Each organization can store up to 2 GiB of uploads in total.

## Limits and safety checks

{{app}} treats archives as untrusted input and checks them twice, once when you upload and again when the build server unpacks them. An archive is refused when it:

- is larger than 200 MiB, or has more than 20,000 entries, or expands to more than 1 GiB
- contains a single file larger than 512 MiB, a path longer than 512 bytes, or folders nested deeper than 32 levels
- compresses suspiciously well (more than 200 times), which is how a decompression bomb looks
- contains links that point outside the archive, device files, files with special permission bits, or names that differ only by upper and lower case

A zip that lies about its sizes is only caught when the server unpacks it, and then the build fails.

> **Note:** Uploaded archives are stored unencrypted on the {{app}} server until you delete them or until 24 hours after they stop being used. Do not put passwords in the archive. Use [Environment variables and secrets](./environment-variables-and-secrets.md).

## Common problems

- **"This archive is no longer stored. Upload it again."** The archive was deleted, or it was never attached to a service and expired after 24 hours. Upload it again.
- **The upload is refused.** One of the limits above was hit. The message names which one.
- **The build cannot find the Dockerfile.** Set **Root directory** to the folder that contains it. The preview in the form shows where {{app}} found your files.
- **The deployment says no node can build.** See [Deploy from a Git repository](./deploy-from-git.md) for the build requirements.
