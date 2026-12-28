#!/usr/bin/env bash
# Shared by scripts/package.sh and scripts/package-agent.sh: record one artifact in the release manifest in dist-release/
# and sign it. Source it, do not run it.
#
#   release_publish <kind: control|agent> <artifact file> <version> [manifest file name, default release.json]
#
# One manifest per CPU architecture: release.json is amd64, release-arm64.json is arm64 (an installation's update URL
# points at the one for its CPU). With WCWS_RELEASE_KEY pointing at the offline private key (see
# scripts/release-keygen.sh) this writes <manifest> and <manifest>.sig. Both package scripts add to the same manifest for
# one version, so running them one after the other yields a manifest listing both artifacts. Without the key it writes
# <manifest without .json>.unsigned.json instead, which installations never read: the updater refuses anything that
# is not signed with the pinned key.
# Optional settings: WCWS_RELEASE_CHANNEL (stable|beta, default stable), WCWS_RELEASE_MIN_FROM (oldest version that may
# upgrade directly, default 0.0.0), WCWS_RELEASE_CRITICAL (true|false), WCWS_RELEASE_EXPIRES_DAYS, WCWS_RELEASE_NOTES_FILE
# (default: the CHANGELOG.md section of the version), WCWS_RELEASE_MIGRATION_NOTES_FILE.
# shellcheck shell=bash

release_publish() {
	local kind="$1" artifact="$2" version="$3" manifest="${4:-release.json}"
	local out repo
	repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
	out="$(dirname "$artifact")"
	local args=(--dir "$out" --version "$version" --kind "$kind" --file "$artifact"
		--channel "${WCWS_RELEASE_CHANNEL:-stable}" --min-from "${WCWS_RELEASE_MIN_FROM:-0.0.0}"
		--expires-days "${WCWS_RELEASE_EXPIRES_DAYS:-0}")
	[ -z "${WCWS_RELEASE_CRITICAL:-}" ] || args+=(--critical "$WCWS_RELEASE_CRITICAL")
	if [ -n "${WCWS_RELEASE_NOTES_FILE:-}" ]; then
		args+=(--notes-file "$WCWS_RELEASE_NOTES_FILE")
	else
		args+=(--changelog "$repo/CHANGELOG.md")
	fi
	[ -z "${WCWS_RELEASE_MIGRATION_NOTES_FILE:-}" ] || args+=(--migration-notes-file "$WCWS_RELEASE_MIGRATION_NOTES_FILE")

	if [ -z "${WCWS_RELEASE_KEY:-}" ]; then
		node "$repo/scripts/release-tool.mjs" manifest "${args[@]}" --name "${manifest%.json}.unsigned.json"
		printf '\033[1;33mUNSIGNED\033[0m no WCWS_RELEASE_KEY set: wrote %s/%s only.\n' "$out" "${manifest%.json}.unsigned.json" >&2
		printf '         Installations refuse unsigned releases. This build is for local tests; do not publish it.\n' >&2
		return 0
	fi
	[ -f "$WCWS_RELEASE_KEY" ] || {
		printf 'package: WCWS_RELEASE_KEY=%s does not exist\n' "$WCWS_RELEASE_KEY" >&2
		return 1
	}
	node "$repo/scripts/release-tool.mjs" manifest "${args[@]}" --name "$manifest"
	node "$repo/scripts/release-tool.mjs" sign --key "$WCWS_RELEASE_KEY" --pin "$repo/deploy/release-public-key.pem" --file "$out/$manifest"
}

# release_preflight: when WCWS_RELEASE_KEY is set, prove before the long build that the key is usable and is pinned in
# deploy/release-public-key.pem (the file the image and the packages pin). Without a key it only announces UNSIGNED.
release_preflight() {
	local repo
	repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
	if [ -z "${WCWS_RELEASE_KEY:-}" ]; then
		printf '\033[1;33mUNSIGNED\033[0m WCWS_RELEASE_KEY is not set: this build will not be installable by the updater.\n' >&2
		return 0
	fi
	[ -f "$WCWS_RELEASE_KEY" ] || {
		printf 'package: WCWS_RELEASE_KEY=%s does not exist\n' "$WCWS_RELEASE_KEY" >&2
		return 1
	}
	node "$repo/scripts/release-tool.mjs" preflight --key "$WCWS_RELEASE_KEY" --pin "$repo/deploy/release-public-key.pem"
}
