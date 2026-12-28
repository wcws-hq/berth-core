#!/usr/bin/env bash
# Generate the offline Ed25519 key that signs Berth releases.
#
#   scripts/release-keygen.sh /path/outside/the/repo/wcws-release.key
#
# Writes the private key to the path you choose (mode 0600, refuses to overwrite and refuses a path inside this
# repository) and <path>.pub next to it, then prints the public key. Paste that into deploy/release-public-key.pem,
# commit it, and keep the private key offline (docs/RELEASING.md, "Key custody"). The private key signs releases
# through scripts/package.sh and scripts/package-agent.sh when WCWS_RELEASE_KEY points at it.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
ROOT="$PWD"

die() {
	printf 'release-keygen: %s\n' "$*" >&2
	exit 1
}

[ $# -eq 1 ] || die "usage: scripts/release-keygen.sh <private-key-path>"
command -v node >/dev/null || die "node is required"

TARGET_DIR="$(dirname "$1")"
[ -d "$TARGET_DIR" ] || die "the directory $TARGET_DIR does not exist"
TARGET="$(cd "$TARGET_DIR" && pwd -P)/$(basename "$1")"
case "$TARGET" in
"$ROOT"/*) die "the key must live outside the repository ($ROOT); choose another path" ;;
esac

node scripts/release-tool.mjs keygen "$TARGET"
chmod 600 "$TARGET"
chmod 644 "$TARGET.pub"
cat >&2 <<EOM

Private key: $TARGET (mode 600)
Public key:  $TARGET.pub

Next:
  1. Paste the PEM block printed above into deploy/release-public-key.pem (replace the placeholder text).
  2. Commit it. Every control plane image and agent package built from that commit pins this key.
  3. Back up the private key offline (two copies, separate places). Anyone holding it can publish updates
     that every installation pinning the key will install; losing it means a new key and a manual reinstall.
  4. Publish releases with: WCWS_RELEASE_KEY=$TARGET scripts/package.sh
EOM
