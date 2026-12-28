# Internal names that still say wcws

The product is called Berth (formerly WCWS Control). Only the names people read changed. Many technical
identifiers still spell `wcws` because renaming them would break a running install, an enrolled agent, a stored
file or a signed artifact. They are stable on purpose. Do not rename one without a migration that moves existing
installs across, and update this list when you add or change one.

`pnpm brand:check` (part of `pnpm gate`) fails when the old product name, `WCWS Control` or the bare word `WCWS`,
appears in UI text, docs, scripts or release package names. The few exceptions are listed at the top of
`scripts/check-brand.mjs`, each with its reason.

## Code and packaging

| Identifier | Why it stays |
| --- | --- |
| npm scope `@wcws/*`, root package `wcws-framework` | Workspace wiring and lockfile; never published. |
| `wcws` CLI binary (`apps/cli`), `wcws-agent` binary | Documented commands, scripts and runbooks call them by this name. |
| `WCWS_*` environment variables | Operators have them in `.env` files and compose files. |
| `wcws.io/*` Docker and Kubernetes label keys | Cleanup and ownership checks select resources by these labels; changing them would orphan running workloads. |
| `wcws-*` container, volume, network and compose project names (`wcws-control_pgdata`, `wcws-edge-proxy`, and so on) | Existing data lives in them. |
| Image names `wcws/control-plane`, `wcws-local/*` | Referenced by the compose file of running installs and by rollback copies. The image title label says Berth. |
| Kubernetes namespace `wcws-system`, ServiceAccount, ClusterRole and field manager `wcws-agent` | Installed in clusters by `deploy/k8s/agent-rbac.yaml`; ownership of applied fields depends on the manager name. |
| Kind cluster `wcws-dev` | Name of the local development cluster. |

## Host install

| Identifier | Why it stays |
| --- | --- |
| `/opt/wcws-control` install directory | Where running installs keep `.env`, backups and rollback copies. |
| `/var/lib/wcws-agent` data directory and the `wcws-agent` system user | The agent identity and keys live there. |
| systemd units `wcws-updater`, `wcws-updater-auto`, `wcws-agent`, `wcws-agent-swap` and the `wcws-updater` command | Enabled units on existing hosts; the updater and the swap helper are started by name. |
| Backup file names `wcws-db-*.dump.age`, `wcws-masterkey-*.json.age`, `wcws-platform.dump.age` | Restore runbooks and scripts look for them. |
| Postgres database and role `wcws` | Existing databases. |

## Protocol, formats and security

| Identifier | Why it stays |
| --- | --- |
| Subprotocol `wcws.agent.v1` | Agents and the control plane agree on it during the handshake. |
| Join token prefix `wcws_join_v1.` | Issued tokens carry it and the agent checks it. |
| SPIFFE ids `spiffe://wcws/agent/...` | Part of issued agent certificates. |
| Certificate subjects (`O=WCWS`, `O=WCWS Agent`, `O=WCWS Gateway`) and the CA common name `WCWS Control CA` | Already present in issued certificates and the stored CA. |
| Release manifest `product: "wcws-control"` | Signed into every manifest; installed updaters and the signature check require it. |
| Signing contexts and the pinned release key format | Changing them invalidates every signed artifact. |
| Session cookie prefix `wcws`, API key prefix `wcws_`, headers `x-wcws-*` | Live sessions, issued keys and webhook receivers depend on them. |
| Project bundle format `wcws.project` and the `.wcws.json` extension | Exported files must stay importable. |
| Postgres advisory lock names `wcws.*` | Running API instances coordinate on them. |
| Browser storage keys `wcws.*` | Keep each user's saved sidebar and checklist state. |

## Release files

Release packages are named `berth-control-<version>-linux-<arch>.tar.gz` and
`berth-agent-<version>-linux-<arch>.tar.gz`. The top directory inside is `berth-control-<version>` and
`berth-agent-<version>-linux-<arch>`. The installer, the host updater, the agent swap helper and the packaging scripts all use these
names; change them together.
