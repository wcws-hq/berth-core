#!/usr/bin/env bash
# Build the node agent package for Linux on a workstation.
#
#   scripts/package-agent.sh                amd64 (the default) -> dist-release/berth-agent-<version>-linux-amd64.tar.gz (+ .sha256)
#   scripts/package-agent.sh --arch arm64   arm64 only
#   scripts/package-agent.sh --arch all     both (BERTH_ARCH=all does the same)
#
# Contents: the agent bundle (minified, no source maps), its production node_modules (pure JavaScript, built inside a
# container for the target platform from pnpm-lock.yaml), the official Node.js binary for that CPU (downloaded here,
# SHA-256 checked against nodejs.org and a pin below), a hardened systemd unit, the licence texts and the install and
# uninstall scripts. The server needs no Node.js, npm or internet access to install it. scripts/verify-release-contents.sh
# refuses a package that carries source, maps, tests, .env files or keys. Run it with the same --arch as
# scripts/package.sh: the signed manifest of an architecture lists that architecture's control plane and agent together.
set -euo pipefail
# Same file modes whatever the caller's umask, and no AppleDouble (._*) files from macOS tar.
umask 022
export COPYFILE_DISABLE=1
cd "$(dirname "$0")/.."
ROOT="$PWD"

# Node 24 LTS line, pinned. Each hash is also checked against nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt.
NODE_VERSION="24.22.3"
NODE_SHA256_X64="4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb"
NODE_SHA256_ARM64="6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1767225600}"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() {
	printf 'package-agent: %s\n' "$*" >&2
	exit 1
}
sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

ARCH_ARG="${BERTH_ARCH:-amd64}"
while [ $# -gt 0 ]; do
	case "$1" in
	--arch)
		[ $# -ge 2 ] || die "--arch needs amd64, arm64 or all"
		ARCH_ARG="$2"
		shift 2
		;;
	-h | --help)
		sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
done
case "$ARCH_ARG" in
amd64 | arm64) ARCHES="$ARCH_ARG" ;;
all) ARCHES="amd64 arm64" ;;
*) die "--arch must be amd64, arm64 or all (got '$ARCH_ARG')" ;;
esac

command -v docker >/dev/null || die "docker is required"
docker buildx version >/dev/null 2>&1 || die "docker buildx is required"
docker info >/dev/null 2>&1 || die "the Docker daemon is not running"
command -v node >/dev/null || die "node is required (reads the version from package.json)"
command -v curl >/dev/null || die "curl is required"
# shellcheck source=release-publish.sh
. "$ROOT/scripts/release-publish.sh"
release_preflight || die "the release key is not usable"

VERSION="${WCWS_RELEASE_VERSION:-$(node -p "require('./package.json').version")}"
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "invalid version '$VERSION'"
for licence_file in LICENSE NOTICE THIRD_PARTY_NOTICES.md; do
	[ -f "$licence_file" ] || die "$licence_file is missing; every release ships the licence texts"
done
OUT="$ROOT/dist-release"
CACHE="$OUT/.cache"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$CACHE"

# package_arch <amd64|arm64>
package_arch() {
	local arch="$1" node_arch node_sha name stage tarball manifest node_tarball published actual native stamp tar_bin list
	case "$arch" in
	amd64) node_arch=x64 node_sha="$NODE_SHA256_X64" ;;
	arm64) node_arch=arm64 node_sha="$NODE_SHA256_ARM64" ;;
	esac
	name="berth-agent-$VERSION-linux-$arch"
	stage="$OUT/.stage/$arch/$name"
	tarball="$name.tar.gz"
	manifest=release.json
	[ "$arch" = amd64 ] || manifest="release-$arch.json"
	node_tarball="node-v$NODE_VERSION-linux-$node_arch.tar.xz"
	rm -rf "${WORK:?}/$arch"
	mkdir -p "$WORK/$arch"

	say "Fetching Node.js $NODE_VERSION (linux-$node_arch) and verifying it"
	curl -fsSL --proto '=https' --tlsv1.2 -o "$WORK/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
	published="$(awk -v f="$node_tarball" '$2 == f { print $1 }' "$WORK/SHASUMS256.txt")"
	[ -n "$published" ] || die "$node_tarball is not listed in nodejs.org SHASUMS256.txt"
	[ "$published" = "$node_sha" ] || die "nodejs.org lists $published for $node_tarball but this script pins $node_sha; check the release and update the pin"
	if [ -f "$CACHE/$node_tarball" ] && [ "$(sha256_of "$CACHE/$node_tarball" | cut -d' ' -f1)" = "$node_sha" ]; then
		say "Using the verified download in $CACHE"
	else
		curl -fSL --proto '=https' --tlsv1.2 -o "$CACHE/$node_tarball.part" "https://nodejs.org/dist/v$NODE_VERSION/$node_tarball"
		mv "$CACHE/$node_tarball.part" "$CACHE/$node_tarball"
	fi
	actual="$(sha256_of "$CACHE/$node_tarball" | cut -d' ' -f1)"
	[ "$actual" = "$node_sha" ] || die "SHA-256 of $node_tarball is $actual, expected $node_sha"
	say "Node.js tarball SHA-256 matches nodejs.org ($node_sha)"

	say "Building the agent bundle and linux/$arch production dependencies"
	docker buildx build --platform "linux/$arch" --file deploy/Dockerfile.control-plane \
		--target agent-release --output "type=local,dest=$WORK/$arch/agent" . >/dev/null
	[ -f "$WORK/$arch/agent/main.mjs" ] && [ -d "$WORK/$arch/agent/node_modules" ] || die "the agent-release build produced no main.mjs or node_modules"

	say "Checking for native addons"
	native="$(find "$WORK/$arch/agent/node_modules" \( -name '*.node' -o -name binding.gyp \) -type f 2>/dev/null | head -n 5)"
	[ -z "$native" ] || die "native addons in the agent dependencies: $native"
	# ssh2 (a docker-modem dependency, used only for ssh:// Docker hosts) probes two optional native modules inside
	# try/catch and falls back to JavaScript. Neither is installed, and the bundle must still start without them.
	node "$WORK/$arch/agent/main.mjs" --help >/dev/null || die "the agent bundle does not start with the packaged node_modules"

	say "Staging $stage"
	rm -rf "${OUT:?}/.stage/$arch" "${OUT:?}/$tarball" "${OUT:?}/$tarball.sha256"
	mkdir -p "$stage/node/bin" "$stage/app"
	tar -xJf "$CACHE/$node_tarball" -C "$WORK/$arch" "node-v$NODE_VERSION-linux-$node_arch/bin/node" "node-v$NODE_VERSION-linux-$node_arch/LICENSE"
	install -m 0755 "$WORK/$arch/node-v$NODE_VERSION-linux-$node_arch/bin/node" "$stage/node/bin/node"
	install -m 0644 "$WORK/$arch/node-v$NODE_VERSION-linux-$node_arch/LICENSE" "$stage/node/LICENSE"
	install -m 0644 "$WORK/$arch/agent/main.mjs" "$stage/app/main.mjs"
	# -P keeps pnpm's relative symlinks (node_modules/<pkg> -> .pnpm/...); resolving them would break sibling lookups.
	cp -RP "$WORK/$arch/agent/node_modules" "$stage/app/node_modules"
	# pnpm leaves a link to the workspace package itself (.pnpm/node_modules/@wcws/agent); nothing resolves through it.
	find -L "$stage/app/node_modules" -type l -exec rm -f {} +
	# pnpm's install bookkeeping carries a timestamp and is not needed to run (keeps the archive reproducible).
	rm -f "$stage/app/node_modules/.modules.yaml" "$stage/app/node_modules/.pnpm/lock.yaml"
	cp deploy/agent/wcws-agent.service deploy/agent/wcws-agent-swap.path deploy/agent/wcws-agent-swap.service "$stage/"
	cp deploy/agent/install-agent.sh deploy/agent/uninstall-agent.sh deploy/agent/wcws-agent-swap.sh "$stage/"
	cp deploy/release/verify.sh "$stage/verify.sh"
	cp scripts/installer/ui.sh "$stage/ui.sh"
	cp LICENSE NOTICE "$WORK/$arch/agent/THIRD_PARTY_NOTICES.md" "$stage/"
	grep -qx '## Installed dependency notices' "$stage/THIRD_PARTY_NOTICES.md" || die "missing dependency notices"
	cp deploy/release-public-key.pem "$stage/release-public-key.pem"
	chmod 0755 "$stage/install-agent.sh" "$stage/uninstall-agent.sh" "$stage/wcws-agent-swap.sh"
	chmod 0644 "$stage/wcws-agent.service" "$stage/wcws-agent-swap.path" "$stage/wcws-agent-swap.service" "$stage/verify.sh" "$stage/ui.sh" \
		"$stage/LICENSE" "$stage/NOTICE" "$stage/THIRD_PARTY_NOTICES.md" "$stage/release-public-key.pem"
	printf '%s\n' "$VERSION" >"$stage/VERSION"
	printf '%s\n' "$arch" >"$stage/ARCH"
	printf 'node v%s linux-%s\n%s  %s\nsource https://nodejs.org/dist/v%s/%s\n' \
		"$NODE_VERSION" "$node_arch" "$node_sha" "$node_tarball" "$NODE_VERSION" "$node_tarball" >"$stage/NODE-VERSION"
	cat >"$stage/README.md" <<EOM
# Berth node agent $VERSION (linux $arch)

Needs: systemd, util-linux (setpriv), and for the Docker runtime Docker Engine. Nothing else: this package carries its
own Node.js (see NODE-VERSION). Use is governed by the LICENSE in this directory; the installer asks you to accept it.

Normally you do not unpack this by hand: run the one-line node installer from your control plane's documentation
(curl -fsSL https://<your get domain>/agent | sudo sh), which downloads, verifies and runs this package. By hand:

    # in the UI: Servers > Add server, copy the join token (single use, 15 minutes)
    sudo BERTH_JOIN_TOKEN=... ./install-agent.sh --accept-license --yes                  # Docker server
    sudo BERTH_JOIN_TOKEN=... ./install-agent.sh --enable-build                          # may also build images from git (needs git)
    sudo BERTH_JOIN_TOKEN=... ./install-agent.sh --runtime kubernetes --kubeconfig ./agent.kubeconfig --context my-cluster

Without BERTH_JOIN_TOKEN the installer asks for it (input hidden). Remove with ./uninstall-agent.sh [--purge].
Updates: with OpenSSL 3, jq and tar present the installer also sets up a root-owned swap helper, so the control plane can
update this agent to a newer signed release (UI: Servers, Update agent). Otherwise install a newer package the same way.
Details, including Kubernetes in-cluster mode and upgrades: docs/DEPLOY.md.
EOM

	say "Writing SHA256SUMS"
	(
		cd "$stage"
		FILES="$(find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
		while IFS= read -r f; do
			sha256_of "$f"
		done <<<"$FILES" >SHA256SUMS
		chmod 0644 SHA256SUMS
	)

	say "Creating $tarball"
	stamp="$(date -u -r "$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S 2>/dev/null || date -u -d "@$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S)"
	find "$stage" -type d -exec chmod 0755 {} +
	find "$stage" -type f -perm -u+x -exec chmod 0755 {} +
	find "$stage" -type f ! -perm -u+x -exec chmod 0644 {} +
	find "$stage" -exec touch -h -t "$stamp" {} +
	tar_bin="$(command -v /usr/bin/tar || command -v tar)"
	list="$WORK/list-$arch"
	(cd "$OUT/.stage/$arch" && find "$name" | LC_ALL=C sort) >"$list"
	if "$tar_bin" --version 2>/dev/null | grep -q 'GNU tar'; then
		OWNER_FLAGS=(--owner=0 --group=0 --numeric-owner --no-recursion)
	else
		OWNER_FLAGS=(--uid 0 --gid 0 --numeric-owner -n)
	fi
	"$tar_bin" -C "$OUT/.stage/$arch" "${OWNER_FLAGS[@]}" -cf - -T "$list" | gzip -n -9 >"$OUT/$tarball"
	(cd "$OUT" && sha256_of "$tarball" >"$tarball.sha256")
	scripts/verify-release-contents.sh agent "$OUT/$tarball" || die "the agent package contains files that must not ship"

	say "Done ($arch)"
	printf '  %s\n  %s\n' "$OUT/$tarball" "$OUT/$tarball.sha256"

	# The signed manifest entry for this package (the control plane serves it to nodes that are told to update).
	release_publish agent "$OUT/$tarball" "$VERSION" "$manifest"
}

for arch in $ARCHES; do
	package_arch "$arch"
done

say "Writing the install scripts"
scripts/installer/render.sh "$OUT"
