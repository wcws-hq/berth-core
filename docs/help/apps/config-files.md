---

title: Config files
summary: Place configuration files such as nginx.conf inside your container without rebuilding the image.
order: 80
tags: [config, files, nginx, secrets]
audience: intermediate
---

Some programs read their settings from files instead of environment variables. A web server reads `nginx.conf`, a database reads a `.cnf` file, and a Java app may read a `.properties` file. With config files you type or paste the content in {{app}}, and the file appears inside the container at the path you choose. You do not have to build it into the image.

## What you need

- A service that already exists.
- The path where the program expects its config, for example `/etc/nginx/conf.d`.

## Add a config file

This example gives an nginx-based service its own server settings.

1. Open the service and click the **Configuration** tab.
2. In the index on the left, under **Build and run**, click **Config files**.
3. Click **Add mount**.
4. In the mount path box, enter the folder, for example `/etc/nginx/conf.d`.
5. In the file name box, enter `default.conf`.
6. Paste the content into the editor below the name:

   ```nginx
   server {
     listen 8080;
     location / {
       root /usr/share/nginx/html;
     }
     location /healthz {
       return 200 "ok";
     }
   }
   ```

7. Need more files in the same folder? Click **Add file** inside the mount.
8. Click **Review and save**, then **Save revision**, then **Redeploy**.

## How it works

- A **mount** is a folder. Every file you list under it is placed in that folder.
- **The folder is replaced.** Mounting at `/etc/nginx/conf.d` hides every other file the image keeps in that folder. Include all the files the program needs there, or mount a folder meant for custom files.
- Files are read-only inside the container, and they are not executable. Do not use this for scripts.
- File names are plain names: letters, digits, dots, dashes and underscores, up to 128 characters. They cannot contain a slash.
- You can have up to 16 mounts, 64 files per mount, and 256 KiB of content across the whole service. A bar under the editors shows how much you have used.
- You cannot mount files under `/var/run`, `/run`, `/proc`, `/sys`, `/dev` or `/boot`, and a mount cannot sit inside a volume path or another mount.

## Files that hold secrets

A plain file keeps its content in the service settings, so anyone who can read the service or its revisions can read the file. For a file with a password or key inside, such as a `.pem` or a settings file with a database password:

1. Turn on the **Secret** switch next to the file name.
2. Paste the content.
3. Save the revision.

The content is stored as an encrypted secret named after the service and file. The settings and revisions only hold a reference. The editor shows "Stored as secret" with the name, and the content stays hidden. To replace it, type new content in the editor. Turning on **Secret** needs permission to create secrets.

## Docker and Kubernetes

The result is the same for you, but the server stores the files differently:

- **Docker servers** put the files into a small named volume, labelled `wcws.io/config-mount` and named after the file contents, and mount it read-only.
- **Kubernetes clusters** use a ConfigMap, or a Secret when any file in the mount is marked secret.

On both, a change to the content rolls out a new set of containers when you redeploy. Old copies are cleaned up after a successful rollout and removed with the service.

## What you should see

Open the **Terminal** tab and run `cat /etc/nginx/conf.d/default.conf`. The content you saved is printed. Trying to edit the file fails, because it is read-only.

## Common problems

- **The program ignores my file.** Check the path and the file name against its documentation. Remember that the mount hides other files in the same folder.
- **The save is refused with "Mounts cannot be nested".** Two paths overlap. Use separate folders, and keep them away from volume paths.
- **The save is refused for size.** The total is above 256 KiB. Trim the files or keep big files in the image.
- **"Mounting files at ... is not allowed".** The path is under a reserved folder. Pick a different folder.
- **A secret file switch is disabled.** You need the permission to create secrets. Ask an organization admin.

For plain variables, see [Environment variables and secrets](./environment-variables-and-secrets.md).
