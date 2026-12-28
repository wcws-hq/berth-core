#!/usr/bin/env bash
# Berth agent swap helper. Runs as root, started by wcws-agent-swap.path when the (unprivileged) agent has staged
# an update, and replaces the agent's program files with that release.
#
#   wcws-agent-swap.sh --prefix /opt/wcws-agent --data-dir /var/lib/wcws-agent --user wcws-agent
#
# The agent already verified what it downloaded from the control plane. This helper does NOT rely on that: it copies
# the three staged files (release.json, release.json.sig, artifact.tar.gz) out of the agent-writable directory first,
# then verifies the Ed25519 signature of the manifest against the pinned key(s) (<prefix>/release-public-key.pem and
# /etc/wcws-agent/release-keys/*.pem, root-owned), checks size and SHA-256 of the package against the signed manifest,
# refuses a version that is not newer than the installed one, extracts the package itself, and only then stops the
# agent, swaps app/, node/ and VERSION (keeping the old ones as *.prev) and starts it again. If the new agent has not
# connected to the control plane within two minutes it puts the old files back and starts them. A compromised agent
# can therefore only ever install a genuinely signed, newer agent release.
set -euo pipefail
umask 022

PREFIX=/opt/wcws-agent
DATA=/var/lib/wcws-agent
SVC_USER=wcws-agent
SERVICE=wcws-agent.service
CONNECT_TIMEOUT_SEC="${WCWS_AGENT_SWAP_TIMEOUT_SEC:-120}"
MANIFEST_MAX=262144
SIGNATURE_MAX=4096
PACKAGE_MAX=536870912
EXTRA_KEYS_DIR=/etc/wcws-agent/release-keys

say() { printf '==> %s\n' "$*"; }
die() {
	printf 'wcws-agent-swap: %s\n' "$*" >&2
	exit 1
}

while [ $# -gt 0 ]; do
	case "$1" in
	--prefix | --data-dir | --user)
		[ $# -ge 2 ] || die "$1 needs a value"
		case "$1" in
		--prefix) PREFIX="$2" ;;
		--data-dir) DATA="$2" ;;
		--user) SVC_USER="$2" ;;
		esac
		shift 2
		;;
	*) die "unknown option: $1" ;;
	esac
done

# shellcheck source=../release/verify.sh
. "$PREFIX/verify.sh"

UPDATES="$DATA/updates"
WORK="$PREFIX/.swap-work"
LOCK="$PREFIX/.swap-lock"
HAVE_LOCK=0

# shellcheck disable=SC2329 # runs from the EXIT trap
cleanup() {
	rm -rf "$WORK"
	[ "$HAVE_LOCK" = 0 ] || rm -rf "$LOCK"
}
trap cleanup EXIT

# result <status> <message>: what happened, for the operator (journalctl -u wcws-agent-swap) and for the agent's
# data directory. Written without following a link someone left at that name.
result() {
	local tmp
	say "$2"
	tmp="$(mktemp "$UPDATES/.result.XXXXXX")" || return 0
	jq -n --arg status "$1" --arg message "$2" --arg version "${NEW_VERSION:-}" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
		'{schema: 1, status: $status, version: $version, message: $message, at: $at}' >"$tmp" 2>/dev/null || {
		rm -f "$tmp"
		return 0
	}
	chown "$SVC_USER" "$tmp" 2>/dev/null || true
	chmod 644 "$tmp"
	mv -f "$tmp" "$UPDATES/result.json"
}

fail() { # fail <message>: refuse the staged update, leave the running agent alone
	result refused "$1"
	rm -rf "$UPDATES/staged"
	exit 1
}

[ "$(id -u)" = 0 ] || die "run as root"
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required"; }
need jq
need openssl
need tar
need systemctl

if ! mkdir "$LOCK" 2>/dev/null; then
	pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
	if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
		say "another swap is running"
		sleep 20
		exit 0
	fi
	rm -rf "$LOCK"
	mkdir "$LOCK" || die "cannot take the swap lock"
fi
printf '%s\n' "$$" >"$LOCK/pid"
HAVE_LOCK=1

# ---------------------------------------------------------------------------------------------- read the request
PENDING="$UPDATES/pending.json"
NEW_VERSION=""
if [ ! -f "$PENDING" ] || [ -L "$PENDING" ] || [ "$(file_size "$PENDING")" -gt 4096 ]; then
	rm -f "$PENDING"
	die "no valid pending update; ignoring it"
fi
if ! jq -e --arg semver "$SEMVER_RE" '
	type == "object" and .schema == 1 and (.version | type == "string" and test($semver))
' "$PENDING" >/dev/null 2>&1; then
	rm -f "$PENDING"
	fail "the staged update request is malformed"
fi
NEW_VERSION="$(jq -r .version "$PENDING")"
# Consumed now, so the path unit cannot start this again while we work.
rm -f "$PENDING"

INSTALLED="$(tr -d '[:space:]' <"$PREFIX/VERSION")"
[[ "$INSTALLED" =~ $SEMVER_RE ]] || fail "the installed version '$INSTALLED' is not a semantic version"
[ "$(semver_cmp "$NEW_VERSION" "$INSTALLED")" = 1 ] ||
	fail "refusing $NEW_VERSION: it is not newer than the installed $INSTALLED (downgrades are never done from here)"

# ------------------------------------------------------------------------- copy out of the agent's directory first
STAGED="$UPDATES/staged"
[ -d "$STAGED" ] && [ ! -L "$STAGED" ] || fail "nothing is staged"
rm -rf "$WORK"
mkdir -p "$WORK"
chmod 0700 "$WORK"
copy_staged() { # copy_staged <name> <max bytes>: a regular file, size capped, read once into root's own directory
	local src="$STAGED/$1" size
	[ -f "$src" ] && [ ! -L "$src" ] || fail "the staged update is missing $1"
	size="$(file_size "$src")"
	[ "$size" -le "$2" ] || fail "the staged $1 is larger than allowed"
	head -c "$(($2 + 1))" "$src" >"$WORK/$1"
	[ "$(file_size "$WORK/$1")" -le "$2" ] || fail "the staged $1 is larger than allowed"
}
copy_staged release.json "$MANIFEST_MAX"
copy_staged release.json.sig "$SIGNATURE_MAX"
copy_staged artifact.tar.gz "$PACKAGE_MAX"

# ----------------------------------------------------------------------------------------------- verify everything
keys=("$PREFIX/release-public-key.pem")
for f in "$EXTRA_KEYS_DIR"/*.pem; do
	[ -f "$f" ] && keys+=("$f")
done
grep -qs 'BEGIN PUBLIC KEY' "${keys[@]}" || fail "no release key is pinned in $PREFIX/release-public-key.pem"
verify_manifest "$WORK/release.json" "$WORK/release.json.sig" "${keys[@]}" ||
	fail "the signature of the release manifest does not match any pinned release key"
jq -e --arg semver "$SEMVER_RE" '
	type == "object" and .schema == 1 and .product == "wcws-control" and (.version | type == "string" and test($semver))
	and (.artifacts | type == "array" and length >= 1 and length <= 16)
	and all(.artifacts[]; (.kind | IN("control", "agent")) and (.name | test("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
		and (.size | type == "number" and . == floor and . >= 1) and (.sha256 | test("^[0-9a-f]{64}$")))
	and ([.artifacts[] | select(.kind == "agent")] | length == 1)
' "$WORK/release.json" >/dev/null 2>&1 || fail "the signed manifest is not valid or has no agent package"
[ "$(jq -r .version "$WORK/release.json")" = "$NEW_VERSION" ] || fail "the signed release is not the version that was staged"
EXPIRES="$(jq -r '(.expiresAt // "") | if . == "" then "0" else (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | tostring) end' "$WORK/release.json" 2>/dev/null)" ||
	fail "the signed manifest has an invalid date"
[ "$EXPIRES" = 0 ] || [ "$EXPIRES" -gt "$(date +%s)" ] || fail "the signed manifest has expired"
read -r ARTIFACT_SIZE ARTIFACT_SHA <<<"$(jq -r '.artifacts[] | select(.kind == "agent") | [(.size | tostring), .sha256] | join(" ")' "$WORK/release.json")"
[ "$(file_size "$WORK/artifact.tar.gz")" = "$ARTIFACT_SIZE" ] || fail "the staged package does not have the size in the signed manifest"
[ "$(sha256_of "$WORK/artifact.tar.gz")" = "$ARTIFACT_SHA" ] || fail "the staged package does not match the SHA-256 in the signed manifest"

# The package name carries the CPU. Installs older than the arm64 support have no ARCH file and are amd64.
ARCH="$(tr -d '[:space:]' <"$PREFIX/ARCH" 2>/dev/null || true)"
[[ "$ARCH" =~ ^(amd64|arm64)$ ]] || ARCH=amd64
TOP="berth-agent-$NEW_VERSION-linux-$ARCH"
PROBLEM="$(package_problem "$WORK/artifact.tar.gz" "$TOP" "$WORK")"
[ -z "$PROBLEM" ] || fail "$PROBLEM"
mkdir -p "$WORK/new"
tar -xzf "$WORK/artifact.tar.gz" -C "$WORK/new" --no-same-owner
PKG="$WORK/new/$TOP"
(cd "$PKG" && sha256sum --check --quiet SHA256SUMS) >/dev/null 2>&1 || fail "the package checksums do not match"
[ "$(tr -d '[:space:]' <"$PKG/VERSION")" = "$NEW_VERSION" ] || fail "the package VERSION does not match the manifest"
[ -x "$PKG/node/bin/node" ] && [ -f "$PKG/app/main.mjs" ] || fail "the package is incomplete"
"$PKG/node/bin/node" "$PKG/app/main.mjs" --help >/dev/null 2>&1 || fail "the new agent does not start on this host"

# ----------------------------------------------------------------------------------------------------- swap files
swap_in() {
	say "Stopping the agent"
	systemctl stop "$SERVICE"
	rm -rf "$PREFIX/app.prev" "$PREFIX/node.prev" "$PREFIX/VERSION.prev"
	mv "$PREFIX/app" "$PREFIX/app.prev"
	mv "$PREFIX/node" "$PREFIX/node.prev"
	mv "$PREFIX/VERSION" "$PREFIX/VERSION.prev"
	mv "$PKG/app" "$PREFIX/app"
	mv "$PKG/node" "$PREFIX/node"
	install -m 0644 "$PKG/VERSION" "$PREFIX/VERSION"
}

swap_back() {
	systemctl stop "$SERVICE" || true
	rm -rf "$PREFIX/app" "$PREFIX/node" "$PREFIX/VERSION"
	mv "$PREFIX/app.prev" "$PREFIX/app"
	mv "$PREFIX/node.prev" "$PREFIX/node"
	mv "$PREFIX/VERSION.prev" "$PREFIX/VERSION"
}

# connected_on_new: the new agent reports itself connected, with the new version, since the swap started.
connected_on_new() {
	local since="$1"
	systemctl is-active --quiet "$SERVICE" &&
		jq -e --arg v "$NEW_VERSION" --arg since "$since" \
			'.connected == true and .version == $v and (.since[0:19] >= $since)' "$DATA/agent/state.json" >/dev/null 2>&1
}

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%S)"
swap_in
say "Starting $NEW_VERSION and waiting up to ${CONNECT_TIMEOUT_SEC}s for it to connect"
systemctl start "$SERVICE" || true
waited=0
while [ "$waited" -lt "$CONNECT_TIMEOUT_SEC" ]; do
	if connected_on_new "$STARTED_AT"; then
		rm -rf "$UPDATES/staged"
		# Pick up this release's helper, verification library, pinned key and licence texts for the next update (a key
		# rotation ships here).
		for file in wcws-agent-swap.sh verify.sh ui.sh release-public-key.pem ARCH LICENSE NOTICE THIRD_PARTY_NOTICES.md; do
			if [ -f "$PKG/$file" ]; then
				install -m "$([ "$file" = wcws-agent-swap.sh ] && echo 0755 || echo 0644)" "$PKG/$file" "$PREFIX/$file.new"
				mv -f "$PREFIX/$file.new" "$PREFIX/$file"
			fi
		done
		result updated "Updated the agent from $INSTALLED to $NEW_VERSION; it is connected"
		exit 0
	fi
	sleep 3
	waited=$((waited + 3))
done

say "The new agent did not connect in time; putting $INSTALLED back"
swap_back
systemctl start "$SERVICE" || true
rm -rf "$UPDATES/staged"
result rolled_back "The agent $NEW_VERSION did not connect to the control plane within ${CONNECT_TIMEOUT_SEC}s; rolled back to $INSTALLED"
exit 1
