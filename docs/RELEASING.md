# Releasing

How to cut, sign and publish a Berth release that people install with one command and that installations update themselves to. Releases are files on any https host (GitHub Releases, S3, a static server). Trust comes from an offline Ed25519 key, not from the host.

## What you publish

`scripts/package.sh` and `scripts/package-agent.sh` write everything into `dist-release/`. These files are the release:

| File | What it is |
| --- | --- |
| `install` | The bootstrap script served at `https://get.<your domain>/install` (control plane). POSIX `sh`, one file, readable top to bottom. |
| `agent` | The bootstrap script served at `https://get.<your domain>/agent` (add a server). |
| `release.json`, `release.json.sig` | Manifest and signature for **amd64**. |
| `release-arm64.json`, `release-arm64.json.sig` | Manifest and signature for **arm64** (only when you built it). |
| `berth-control-<v>-linux-<arch>.tar.gz` | Control plane package: images, compose file, installer, updater, `LICENSE`. |
| `berth-agent-<v>-linux-<arch>.tar.gz` | Node agent package: bundle, its own Node.js, systemd units, installer, `LICENSE`. |
| `*.tar.gz.sha256` | Convenience checksums (the signed manifest is what installers trust). |

You serve **two URLs** on a domain you control (`get.<your domain>` is the convention): `/install` and `/agent`. Everything else lives in one directory on your release host (the "release base URL"), which can be the same host.

The bootstrap scripts are small on purpose: they detect the CPU, download the manifest and its signature, verify the signature with `openssl` against the public key written into the script, download the package the signed manifest names, check its size and SHA-256, unpack it in a temporary directory and start the installer inside. They fetch nothing else and pipe nothing else to a shell.

## How trust works

- You sign each manifest (`release.json`, `release-arm64.json`) with an **offline** Ed25519 private key. `<manifest>.sig` holds the base64 signature of the exact manifest bytes.
- The matching public key is **pinned** at build time into: the `install` and `agent` scripts, `deploy/release-public-key.pem` (copied into the control plane image as `/app/release-public-key.pem`, the control plane package as `<install dir>/release-public-key.pem` and the agent package as `<prefix>/release-public-key.pem`). An operator may add extra keys as `*.pem` files in `<install dir>/release-keys/` (control plane) or `/etc/wcws-agent/release-keys/` (agents). A manifest verifies when any pinned key signed it.
- The manifest names every artifact with size and SHA-256. Nothing is acted on unless the manifest verifies, every download is size capped and SHA-256 checked, and a version lower than the installed one is refused (only an operator on the host can pass `--allow-downgrade`).
- One manifest per CPU: `release.json` is amd64, `release-arm64.json` is arm64. The bootstrap picks the one for the server's CPU and refuses a manifest whose packages are not built for it. The installer writes the matching manifest URL into `.env` so UI and `berth update` updates follow the right architecture.
- Manifest fields: `schema` (1), `product` (`wcws-control`), `version` (semver), `channel` (`stable` or `beta`), `publishedAt`, optional `expiresAt`, `minimumFromVersion`, `critical`, `notes`, `migrationNotes`, `artifacts[]` (`kind` control or agent, `name`, `size`, `sha256`).

## One time: key, licence, URLs

```bash
scripts/release-keygen.sh /secure/offline/berth-release.key     # outside the repository, mode 0600
# paste the printed PEM block into deploy/release-public-key.pem and commit it
```

For an independent distribution, replace the upstream pins in `deploy/release-public-key.pem` with your **public** key before packaging. Use your own installer host and update channel. Never commit the private key. Publish the public key through a separate trusted channel so users can check the bootstrap before running it as root. The signed manifest cannot protect someone who downloads a substituted bootstrap containing a different key.

Keep the `Licence-Version` header in `LICENSE`. The installer uses it to track acceptance. Earlier releases retain the terms shipped with them.

Decide your two URLs:

- **Release base URL**, where the manifests and tarballs live. For GitHub Releases: `https://github.com/<owner>/<repo>/releases/latest/download` (it always serves the files of the latest non-prerelease).
- **Get URL**, where `/install` and `/agent` are served, for example `https://get.example.com`. Any static host works (GitHub Pages, Cloudflare Pages, Netlify, S3 with CloudFront, nginx). Serve the two files with `Content-Type: text/plain`, over https, with no HTML wrapper and no redirect to a page.

## Cut a release

1. Move the CHANGELOG "Unreleased" items to a `## [x.y.z]` heading (they become the release notes) and set the version in the root `package.json` and every workspace `package.json` (`pnpm invariants` checks it).
2. `pnpm gate`, and `scripts/installer/tests/run.sh` (the installer test suite, no server needed).
3. Build and sign (Docker with buildx, Node 24, on your Mac):

```bash
export WCWS_RELEASE_KEY=/secure/offline/berth-release.key
export BERTH_RELEASE_BASE_URL=https://releases.example.com
export BERTH_GET_URL=https://get.example.com
# optional: WCWS_RELEASE_CHANNEL=beta  WCWS_RELEASE_MIN_FROM=1.2.0  WCWS_RELEASE_CRITICAL=true
#           WCWS_RELEASE_EXPIRES_DAYS=180  WCWS_RELEASE_NOTES_FILE=...  WCWS_RELEASE_MIGRATION_NOTES_FILE=...
scripts/package.sh --arch all          # control plane for amd64 and arm64; adds each to its manifest and signs
scripts/package-agent.sh --arch all    # agent for amd64 and arm64; adds each to the same manifests and signs again
```

`--arch` takes `amd64` (the default), `arm64` or `all`. The default is amd64 only because that is what most servers run and the build is the quickest to prove; a Mac builds its own architecture natively and the other one under emulation, which makes `--arch all` several minutes slower, so build the architectures you actually publish. Run both scripts with the same `--arch`: the signed manifest of an architecture lists that architecture's control plane and agent together.

Both scripts check the key against the pinned public key before the long build, and refuse a key that is not pinned. Without `WCWS_RELEASE_KEY` they write `release.unsigned.json` and print `UNSIGNED`: fine for local tests, never installable. Without `BERTH_RELEASE_BASE_URL` or `BERTH_GET_URL` (or without a pinned key) the rendered `install` and `agent` keep a `@...@` placeholder and refuse to run; `scripts/installer/render.sh dist-release` fills them in on its own if you need to re-render without rebuilding.

Each package script also runs `scripts/verify-release-contents.sh` and stops the release when an image or tarball carries source, source maps, `.git`, `.env` files, private keys, tests or files outside the package's allowlist.

4. Publish.

**GitHub Releases** (files in one release, tag `v<x.y.z>`):

```bash
gh release create v1.2.3 --title "Berth 1.2.3" --notes-file notes.md \
  dist-release/release.json dist-release/release.json.sig \
  dist-release/release-arm64.json dist-release/release-arm64.json.sig \
  dist-release/berth-control-1.2.3-linux-*.tar.gz dist-release/berth-agent-1.2.3-linux-*.tar.gz
```

For a beta, add `--prerelease` and point beta installations at a moving tag (`https://github.com/<owner>/<repo>/releases/download/beta/release.json`) or use a URL with `{channel}`; the bootstrap scripts install the stable channel.

**Any static host:** upload the manifests, signatures and tarballs to one https directory and use that directory as `BERTH_RELEASE_BASE_URL`.

Then upload `install` and `agent` to your get host, once. They only change when the base URL, the get URL or a pinned key changes, never per release: they always read the latest manifest. So the two commands your users run are:

```bash
curl -fsSL https://get.example.com/install | sudo sh                 # control plane
curl -fsSL https://get.example.com/agent   | sudo sh                 # each extra server
```

Non-interactive: `curl -fsSL https://get.example.com/install | sudo sh -s -- --domain app.example.com --email me@example.com --yes --accept-license`. For nodes, inject `BERTH_JOIN_TOKEN` into the installer's environment through your automation's secret store. For manual installs use the hidden prompt.

5. Installations take their update URL from `--update-url` (the bootstrap passes the manifest URL for the server's CPU), Settings > Updates, or `WCWS_UPDATE_MANIFEST_URL` in `<install dir>/.env`. `{channel}` in the URL is replaced by `stable` or `beta`; the manifest's `channel` must match the installation's channel.

Known limit: the control plane serves agent updates from the agent package in its own manifest, which is for the control plane's CPU. In a fleet that mixes amd64 and arm64 servers, update agents of the other CPU by running the `agent` one-liner on them again (it keeps the node's enrollment).

## Licence acceptance

Every release ships `LICENSE` (with its `Licence-Version`). The installer asks the user to accept it (interactive prompt, or `--accept-license` when there is no terminal; `--yes` never accepts it) and records the accepted version, time, user and a hash of the text in `<install dir>/license-accepted` (`<prefix>/license-accepted` for agents). Re-running an installer of the same licence version does not ask again. An update with a different `Licence-Version` stops until it is accepted: `sudo berth update --accept-license` (or `sudo BERTH_ACCEPT_LICENSE=1 wcws-updater apply`); the UI shows the failure reason. This also covers installations from before the licence existed: they have no record and are asked once.

## Distributing the open core

The [Apache-2.0 licence](../LICENSE) permits modification, redistribution and commercial hosting of the core. Signing identifies the publisher of a build. It does not restrict who may distribute the software.

Before publishing source or binary packages:

- Include `LICENSE`, retain applicable attribution and `NOTICE` text, and prominently mark modified files. Do not imply upstream endorsement of a fork.
- Exclude directories named `proprietary` and anything built from them. Original material there is subject to [separate terms](../LICENSE_PROPRIETARY).
- Review [third-party notices](../THIRD_PARTY_NOTICES.md) against the versions actually bundled, including templates, fonts, runtimes and container images. Preserve their licences and meet any separate distribution obligations.
- Check both packages for the licence and notice files. Review the public source tree separately: the package allowlist does not check a repository's history.

### Binary package contents

- Node bundles (API, agent, CLI) are built with `scripts/build.mjs --release`: minified, no source maps, a Berth notice at the top and third-party licence comments kept at the end. The web app is built by Vite with minification and `sourcemap: false`. The build fails if any `.map` file exists in a `dist`; the Docker build deletes `.map` files from `node_modules` too.
- The control plane image contains only the built bundles, the web `dist`, the SQL migrations, production `node_modules` and the licence files. The tarballs contain only the installer, units, compose file, images and licence files. `scripts/verify-release-contents.sh` enforces an allowlist and rejects `.ts`, `.tsx`, `.map`, `.git`, `.env`, private keys, tests, fixtures, docs and scripts. No repository metadata, no `tsconfig`, no lockfile.
- No secret may ever be in a bundle. The master key and database password are generated on the server.

Minification reduces package size. It is not access control.

## Channels

`stable` and `beta` are separate manifests (separate URLs, or `{channel}`). Choose the channel in Settings > Updates or `WCWS_UPDATE_CHANNEL`. A manifest for the other channel is refused. Unattended updates never cross a major version.

## Key custody

- Generate and keep the private key on an offline machine; keep two encrypted copies in different places. Never put it in the repository, CI secrets or the build host's shared storage. `scripts/release-tool.mjs` refuses a key file readable by others.
- Whoever holds the key can publish updates every installation will install. A compromised release host cannot, which is the point of signing.
- Releases can carry an `expiresAt` so a captured old manifest cannot be replayed forever.

## Key rotation

1. Generate the new key. Put **both** public keys in `deploy/release-public-key.pem` (old first).
2. Release N: signed with the **old** key, contains both pins. Installations accept it (old key) and, after the update, pin both. Agents get the new pin with their next package. Re-render and re-upload `install` and `agent`: they now carry both keys.
3. Release N+1 onward: sign with the **new** key. Once all installations run N or later, remove the old key from the file in a later release.
4. A leaked key: publish a release signed by the old key only if you still control it; otherwise installations must be updated manually (`install.sh` / `upgrade.sh` from a package you verify yourself) and operators can add the new key as `<install dir>/release-keys/new.pem` to bridge the gap.

## Requirements on the server

Root, systemd for the updater, `curl`, `tar`, `gzip`, `awk` and `bash` for the bootstrap, OpenSSL 3.0 or newer for the signature check (`pkeyutl -rawin`, verified with a built-in Ed25519 self test that the bootstrap runs before it trusts anything; Debian 11 and older with OpenSSL 1.1 are not enough), and `jq` for the host updater. Docker Engine with the Compose plugin is installed from the distribution's packages when missing (apt: `docker.io` and `docker-compose-v2` or `docker-compose-plugin`; dnf: `moby-engine` and `docker-compose`) after the user agrees; where those packages do not exist (Debian 12, RHEL family) the installer prints the manual instructions and stops. The updater is skipped with a warning when a requirement is missing (`sudo wcws-updater selftest` repeats the check).

## Testing the installers

`scripts/installer/tests/run.sh` runs the whole installer chain against stubs (`curl`, `docker`, `openssl` is real, `uname`, `id`, `systemctl`, `ufw`, `ss`, ...) in a temp directory, with no server and no Docker daemon: signature and checksum refusals, wrong CPU, licence acceptance, non-interactive flags, preflight failures, idempotent re-runs, NO_COLOR and non-terminal output, terminal transcripts (kept with `KEEP=1`), the `berth` helper and `verify-release-contents.sh`. `shellcheck` is clean on every script, and `dash -n` on the rendered bootstrap scripts.
