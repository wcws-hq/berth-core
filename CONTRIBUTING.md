# Contributing to Berth

Bug reports, documentation fixes, tests and code changes are welcome. For a large feature or a change to the agent protocol, data format or permissions, open an issue first to discuss compatibility and scope.

## Reporting a problem

Include the Berth version, operating system, CPU architecture, runtime (Docker or Kubernetes), the smallest steps that reproduce the problem, and what you expected instead. Use example domains and synthetic data. Remove identifying details from screenshots and log excerpts. Never attach a database dump, `.env`, setup link, join token or signing key.

For a suspected security issue, contact the maintainers privately rather than opening a public issue or pull request. Use the repository's **Security → Report a vulnerability** option if available. If it is unavailable, ask for a private reporting channel without disclosing details.

## Working locally

Fork the repository, clone your fork and create a topic branch. Use Node.js 24 or newer and the pnpm version in `package.json`'s `packageManager` field. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @wcws/api exec vitest run src/router.test.ts
pnpm --filter @wcws/api typecheck
```

These examples target the API. Use the affected workspace's package name and test path for your change. For a running stack, follow the [local setup instructions](README.md#run-it-on-a-mac). Use a disposable Docker environment, not a production host or cluster. Keep `data/` and generated release files out of your changes.

## Making a change

- Follow the surrounding code and keep the change focused. For a bug fix, add a regression test that fails before the fix and passes afterwards.
- Read the [architecture](docs/ARCHITECTURE.md) and [threat model](docs/THREAT-MODEL.md) before changing trust boundaries. For a new permission or operation, test both allowed and denied cases.
- Update the relevant guide when behaviour changes. For in-app help under `docs/help/`, run `pnpm help:check` and `pnpm brand:check`.
- For installer changes, run `scripts/installer/tests/run.sh`. For end-to-end changes, use `node scripts/e2e.mjs` with the local stack running. Add `--k8s` for a stack started with Kubernetes enabled.

## Opening a pull request

Run `pnpm gate` before submitting. It checks lint, types, tests, unused code, security invariants, help and branding. Describe the problem and the change, link any related issue, list the checks you ran and explain any you could not run. Include migration or rollback instructions if a deployment needs them.

## Licensing

Submit only work you have the right to contribute. Contributions intentionally submitted for inclusion in the core are under [Apache-2.0](LICENSE), as described in section 5. Keep the core usable without material from directories named `proprietary`, which have [separate terms](LICENSE_PROPRIETARY).

For third-party code, assets or dependencies, identify the source, version and licence. Preserve required notices and update [third-party notices](THIRD_PARTY_NOTICES.md) as needed. Do not include material that prevents commercial use or redistribution of the open core.
