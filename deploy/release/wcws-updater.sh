#!/usr/bin/env bash
# Berth host updater. Installed as /usr/local/bin/wcws-updater by install.sh; runs as root.
#
#   wcws-updater check [--url URL]                    fetch and verify the release manifest, say whether an update exists
#   wcws-updater apply [--yes] [--version V] [--url URL] [--allow-downgrade]
#   wcws-updater rollback [--yes]                     go back to the configuration saved by the last upgrade
#   wcws-updater status                               installed version, last update result, rollback availability
#   wcws-updater auto on|off|status                   opt in to unattended updates (daily, minor and patch only)
#   wcws-updater selftest                             check that this host can verify Ed25519 signatures
#   wcws-updater fetch-agent DIR                      download and verify the agent package of the installed version into DIR
#
# systemd runs it in two ways (deploy/release/systemd): wcws-updater.path starts `apply --from-request` when the control
# plane writes <install dir>/updates/request.json, and wcws-updater-auto.timer runs `unattended` once a day.
#
# The control plane is NOT trusted here. A request names only a version and the SHA-256 of the manifest the control plane
# saw. This script downloads the manifest and every artifact itself, verifies the manifest signature against the pinned
# key(s) (<install dir>/release-public-key.pem plus <install dir>/release-keys/*.pem), checks size and SHA-256 of the
# package against the signed manifest, refuses a version older than the installed one (only an operator can pass
# --allow-downgrade, together with --url of an older release), and only then runs the new release's upgrade.sh, which
# backs up the database, loads the images, starts them, waits for /readyz (the container health check) and rolls back
# to the previous images and compose file when the new version does not become healthy.
set -euo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SRC/lib.sh"

INSTALL_DIR="$(resolve_install_dir "$SRC")"
ENV_FILE="$INSTALL_DIR/.env"
# The control plane owns <install dir>/updates (it writes request.json there), so root never follows a path inside it
# except for the two files below; all downloads and extraction happen in WORK_ROOT, which only root can enter.
UPDATES_DIR="$INSTALL_DIR/updates"
WORK_ROOT="$INSTALL_DIR/update-work"
MANIFEST_MAX=262144
SIGNATURE_MAX=4096
PACKAGE_MAX=2147483648
LOCK_DIR=""
WORK=""

# shellcheck disable=SC2329 # runs from the EXIT trap
cleanup() {
	[ -z "$WORK" ] || rm -rf "$WORK"
	[ -z "$LOCK_DIR" ] || rm -rf "$LOCK_DIR"
}
trap cleanup EXIT

usage() {
	sed -n '2,12p' "${BASH_SOURCE[0]}"
}

# ------------------------------------------------------------------------------------------------ status and failure

# status <state> <message>: the file the control plane shows; also echoed for the journal and the terminal.
status() {
	report_status "$1" "$2"
	say "$2"
}

# refuse <message>: record a failed update and stop.
refuse() {
	if [ -n "${WCWS_UPDATE_STATUS_FILE:-}" ]; then
		report_status failed "$1"
	fi
	die "$1"
}

installed_version() {
	local v
	v="$(env_get "$ENV_FILE" WCWS_VERSION)"
	[ -n "$v" ] || v="$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION" 2>/dev/null || true)"
	printf '%s\n' "$v"
}

acquire_lock() {
	local lock="$WORK_ROOT/.lock" pid
	mkdir -p "$WORK_ROOT"
	chmod 0700 "$WORK_ROOT"
	if ! mkdir "$lock" 2>/dev/null; then
		pid="$(cat "$lock/pid" 2>/dev/null || true)"
		if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
			return 1
		fi
		rm -rf "$lock"
		mkdir "$lock" 2>/dev/null || return 1
	fi
	printf '%s\n' "$$" >"$lock/pid"
	LOCK_DIR="$lock"
}

# ------------------------------------------------------------------------------------------------- download and verify

# https_url_ok <url> [strict]: https only, a DNS name, no credentials. strict also refuses names that mean this machine
# (used for a URL hint written by the control plane).
https_url_ok() {
	local url="$1" host
	[[ "$url" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~%+,:=@/-]*)?$ ]] || return 1
	[ "${#url}" -le 512 ] || return 1
	if [ "${2:-}" = strict ]; then
		host="${url#https://}"
		host="${host%%/*}"
		host="${host%%:*}"
		case "$host" in
		localhost | *.localhost | *.local | *.internal | *.lan | *.home) return 1 ;;
		esac
		[[ ! "$host" =~ ^[0-9.]+$ ]] || return 1
		[[ "$host" == *.* ]] || return 1
	fi
	return 0
}

# https_redirect_ok <url>: a redirect target a download may follow. Release hosts answer with a signed address that
# carries a long query string (release-assets.githubusercontent.com/...?sp=r&sig=...), so a query is allowed here and the
# length limit is larger than for the URLs an operator types; everything else is as strict as https_url_ok: https only,
# a plain host name (no user information, no fragment), and the host is still resolved and address-checked on every hop.
https_redirect_ok() {
	local url="$1"
	[[ "$url" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~%+,:=@/-]*)?(\?[A-Za-z0-9._~%+,:=@/\&-]*)?$ ]] || return 1
	[ "${#url}" -le 2048 ] || return 1
	return 0
}

# saved_hint <line number>: a line of the file the control plane saved from Settings > Updates (line 1 the URL,
# line 2 the channel). Empty when there is none; never follows a link and never reads more than a few bytes.
saved_hint() {
	local hint="$UPDATES_DIR/manifest-url"
	if [ -f "$hint" ] && [ ! -L "$hint" ] && [ "$(file_size "$hint")" -le 600 ]; then
		sed -n "${1}p" "$hint" | tr -d '\r'
	fi
}

# manifest_url: where to fetch release.json. The server's own .env wins; a URL the operator saved in the UI is used
# only when .env has none, and then only if it passes the strict check.
manifest_url() {
	local url channel source=env
	url="$(env_get "$ENV_FILE" WCWS_UPDATE_MANIFEST_URL)"
	channel="$(channel_of_env)"
	if [ -z "$url" ]; then
		url="$(saved_hint 1)"
		source=hint
	fi
	[ -n "$url" ] || refuse "no manifest URL: set WCWS_UPDATE_MANIFEST_URL in $ENV_FILE, set it in Settings > Updates, or pass --url"
	url="${url//\{channel\}/$channel}"
	if [ "$source" = hint ]; then
		https_url_ok "$url" strict || refuse "the manifest URL saved from the control plane is not an acceptable https URL"
	else
		https_url_ok "$url" || refuse "the manifest URL must be an https URL"
	fi
	printf '%s\n' "$url"
}

# addr_forbidden <address>: true for anything a release download must never connect to. IPv4: this network, loopback,
# private (RFC 1918), CGNAT, link-local (cloud metadata included: 169.254.169.254), IETF and documentation ranges,
# benchmarking, multicast and reserved, plus the Alibaba (100.100.100.200) and Azure (168.63.129.16) metadata
# addresses. IPv6: only global unicast (2000::/3) outside the documentation, 6to4 and Teredo prefixes is accepted, so
# loopback, link-local, unique-local, multicast and every IPv4-mapped or NAT64 form (which could carry a private IPv4
# address) are refused. Anything that is not an address is refused too.
addr_forbidden() {
	local a
	a="$(printf '%s' "$1" | tr 'A-F' 'a-f')"
	case "$a" in
	*[!0-9a-f.:]* | "") return 0 ;;
	*:*)
		case "$a" in
		2001:db8:* | 2001:0:* | 2001:0db8:* | 2002:* | 3fff:*) return 0 ;;
		[23][0-9a-f][0-9a-f][0-9a-f]:*) return 1 ;;
		esac
		return 0
		;;
	0.* | 10.* | 127.* | 169.254.* | 192.168.* | 192.0.0.* | 192.0.2.* | 192.88.99.* | 198.51.100.* | 203.0.113.*) return 0 ;;
	172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) return 0 ;;
	100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) return 0 ;;
	198.18.* | 198.19.*) return 0 ;;
	168.63.129.16) return 0 ;;
	22[4-9].* | 2[3-5][0-9].*) return 0 ;;
	esac
	[[ "$a" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 0
	return 1
}

# resolve_host <name>: every address the system resolver gives the name, one per line (an IP literal is its own answer).
resolve_host() {
	if [[ "$1" =~ ^[0-9.]+$ || "$1" == *:* ]]; then
		printf '%s\n' "$1"
		return 0
	fi
	getent ahosts "$1" 2>/dev/null | awk '{ print $1 }' | sort -u
}

# resolve_pinned <url>: resolve the host of the URL ONCE, refuse it when any address is not public, and set PIN to the
# value for curl --resolve so the connection goes to exactly the addresses that were checked (a name that answers
# differently a moment later cannot send root's curl somewhere else).
PIN=""
resolve_pinned() {
	local hostport host port addrs a joined=""
	hostport="${1#https://}"
	hostport="${hostport%%/*}"
	host="${hostport%%:*}"
	port=443
	[[ "$hostport" == *:* ]] && port="${hostport##*:}"
	addrs="$(resolve_host "$host")"
	[ -n "$addrs" ] || return 1
	for a in $addrs; do
		addr_forbidden "$a" && return 1
		joined="${joined:+$joined,}$a"
	done
	PIN="$host:$port:$joined"
}

# fetch <url> <dest> <max bytes> <max seconds>: https only, size capped even when the server does not announce a
# length, nothing is trusted yet. Every host, the first and each redirect target (at most 5), is resolved once, must
# resolve only to public addresses and is connected to at exactly those addresses.
fetch() {
	local url="$1" dest="$2" max="$3" seconds="$4" size rc target="$1" hops=0 status location
	while :; do
		resolve_pinned "$target" || {
			rm -f "$dest" "$dest.err" "$dest.hdr"
			refuse "the host of $target does not resolve, or resolves to a loopback, private, link-local or metadata address; refusing it"
		}
		: >"$dest.hdr"
		set +e
		curl --fail --silent --show-error --proto '=https' --tlsv1.2 --resolve "$PIN" \
			--connect-timeout 15 --max-time "$seconds" --max-filesize "$max" --dump-header "$dest.hdr" \
			--output - "$target" 2>"$dest.err" | head -c "$((max + 1))" >"$dest"
		rc="${PIPESTATUS[0]}"
		set -e
		status="$(tr -d '\r' <"$dest.hdr" 2>/dev/null | awk '/^HTTP/ { s = $2 } END { print s }' || true)"
		location=""
		case "$status" in
		301 | 302 | 303 | 307 | 308)
			location="$(awk 'tolower($1) == "location:" { v = $2 } END { print v }' "$dest.hdr" | tr -d '\r')"
			;;
		esac
		[ -n "$location" ] || break
		hops=$((hops + 1))
		if [ "$hops" -gt 5 ]; then
			rm -f "$dest" "$dest.err" "$dest.hdr"
			refuse "too many redirects while downloading $url"
		fi
		https_redirect_ok "$location" || {
			rm -f "$dest" "$dest.err" "$dest.hdr"
			refuse "$url redirects to a URL that is not an acceptable https URL"
		}
		target="$location"
	done
	rm -f "$dest.hdr"
	size="$(file_size "$dest")"
	if [ "$size" -gt "$max" ]; then
		rm -f "$dest" "$dest.err"
		refuse "$(basename "$url") is larger than the $max bytes allowed; refusing it"
	fi
	if [ "$rc" != 0 ]; then
		local why
		why="$(head -n 1 "$dest.err" 2>/dev/null || true)"
		rm -f "$dest" "$dest.err"
		refuse "could not download $url (curl exit $rc${why:+: $why})"
	fi
	rm -f "$dest.err"
}

M_VERSION="" M_CHANNEL="" M_MINFROM="" M_CRITICAL="" M_EXPIRES="" M_NAME="" M_SIZE="" M_SHA="" M_DIGEST="" M_FILE=""

pinned_keys() {
	local f
	printf '%s\n' "$INSTALL_DIR/release-public-key.pem"
	for f in "$INSTALL_DIR"/release-keys/*.pem; do
		[ -f "$f" ] && printf '%s\n' "$f"
	done
	return 0
}

# load_manifest <url>: download release.json and release.json.sig into $WORK, verify the signature BEFORE reading any
# field, then validate the document. Sets the M_* variables. Refuses on any failure.
load_manifest() {
	local url="$1" manifest="$WORK/release.json" sig="$WORK/release.json.sig" line keys=() key
	fetch "$url" "$manifest" "$MANIFEST_MAX" 60
	fetch "$url.sig" "$sig" "$SIGNATURE_MAX" 30
	while IFS= read -r key; do keys+=("$key"); done < <(pinned_keys)
	if ! grep -qs 'BEGIN PUBLIC KEY' "${keys[@]}"; then
		refuse "no release key is pinned in $INSTALL_DIR/release-public-key.pem, so no update can be verified"
	fi
	verify_manifest "$manifest" "$sig" "${keys[@]}" ||
		refuse "the signature of the release manifest does not match any pinned release key; refusing it"
	jq -e --arg semver "$SEMVER_RE" '
		type == "object" and .schema == 1 and .product == "wcws-control"
		and (.version | type == "string" and test($semver))
		and (.channel | IN("stable", "beta"))
		and (.minimumFromVersion | type == "string" and test($semver))
		and ((.critical // false) | type == "boolean")
		and (.artifacts | type == "array" and length >= 1 and length <= 16)
		and all(.artifacts[];
			(.kind | IN("control", "agent")) and (.name | test("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
			and (.size | type == "number" and . == floor and . >= 1) and (.sha256 | test("^[0-9a-f]{64}$")))
		and ([.artifacts[] | select(.kind == "control")] | length == 1)
	' "$manifest" >/dev/null 2>&1 || refuse "the release manifest is signed but not in a format this updater understands (update the installer first)"
	line="$(jq -r '[.version, .channel, .minimumFromVersion, ((.critical // false) | tostring),
		((.expiresAt // "") | if . == "" then "0" else (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | tostring) end),
		(.artifacts[] | select(.kind == "control") | .name, (.size | tostring), .sha256)] | join(" ")' "$manifest" 2>/dev/null)" ||
		refuse "the release manifest has an invalid date"
	read -r M_VERSION M_CHANNEL M_MINFROM M_CRITICAL M_EXPIRES M_NAME M_SIZE M_SHA <<<"$line"
	[ "$M_EXPIRES" = 0 ] || [ "$M_EXPIRES" -gt "$(date +%s)" ] || refuse "the release manifest has expired"
	M_DIGEST="$(sha256_of "$manifest")"
	M_FILE="$manifest"
}

# channel_of_env: the channel the manifest must be for: .env, else the one saved from the UI, else stable.
channel_of_env() {
	local c
	c="$(env_get "$ENV_FILE" WCWS_UPDATE_CHANNEL)"
	[ -n "$c" ] || c="$(saved_hint 2)"
	[[ "$c" =~ ^(stable|beta)$ ]] || c=stable
	printf '%s\n' "$c"
}

# extract_package <tarball> <dest> <expected top directory>: refuse anything but plain files and directories inside
# one top directory (verify.sh, package_problem), then extract.
extract_package() {
	local tarball="$1" dest="$2" top="$3" bad
	bad="$(package_problem "$tarball" "$top" "$WORK")"
	[ -z "$bad" ] || refuse "$bad; refusing it"
	mkdir -p "$dest"
	tar -xzf "$tarball" -C "$dest" --no-same-owner
}

# ------------------------------------------------------------------------------------------------------------- apply

# apply_release <id> <wanted version or ""> <wanted manifest digest or ""> <allow downgrade 0|1> <url>
apply_release() {
	local id="$1" want_version="$2" want_digest="$3" allow_downgrade="$4" url="$5"
	local installed order package top stage rc
	installed="$(installed_version)"
	WORK="$WORK_ROOT/$id"
	rm -rf "$WORK"
	mkdir -p "$WORK" "$UPDATES_DIR"

	export WCWS_UPDATE_STATUS_FILE="$UPDATES_DIR/status.json"
	export WCWS_UPDATE_ID="$id"
	export WCWS_UPDATE_FROM="$installed"
	export WCWS_UPDATE_TO="$want_version"
	export WCWS_UPDATE_STARTED
	WCWS_UPDATE_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	export WCWS_UPDATE_ROLLBACK=""
	status checking "Checking the release manifest"
	[[ "$installed" =~ $SEMVER_RE ]] || refuse "the installed version '$installed' is not a semantic version, so it cannot be compared"
	need docker
	docker info >/dev/null 2>&1 || refuse "cannot reach the Docker daemon"
	docker compose version >/dev/null 2>&1 || refuse "the Docker Compose v2 plugin is required"
	[ -n "$url" ] || url="$(manifest_url)"

	load_manifest "$url"
	WCWS_UPDATE_TO="$M_VERSION"
	[ "$M_CHANNEL" = "$(channel_of_env)" ] || refuse "the manifest is for the $M_CHANNEL channel, but this installation follows $(channel_of_env)"
	[ -z "$want_version" ] || [ "$M_VERSION" = "$want_version" ] ||
		refuse "the published release is $M_VERSION, not the requested $want_version"
	[ -z "$want_digest" ] || [ "$M_DIGEST" = "$want_digest" ] ||
		refuse "the published manifest is not the one that was requested (its digest changed); check again in the UI"

	order="$(semver_cmp "$M_VERSION" "$installed")"
	if [ "$order" = 0 ]; then
		status healthy "Already running $installed"
		return 0
	fi
	if [ "$order" = -1 ] && [ "$allow_downgrade" != 1 ]; then
		refuse "refusing to install $M_VERSION over $installed: that is a downgrade. Only an operator can allow it on this host with --allow-downgrade"
	fi
	if [ "$order" = 1 ] && [ "$(semver_cmp "$installed" "$M_MINFROM")" = -1 ]; then
		refuse "$M_VERSION cannot be installed directly over $installed; upgrade to $M_MINFROM or newer first"
	fi
	[ "$M_SIZE" -le "$PACKAGE_MAX" ] || refuse "the package is larger than $PACKAGE_MAX bytes"

	local free_kb
	free_kb="$(df -Pk "$WORK_ROOT" | awk 'NR == 2 { print $4 }')"
	[ "$free_kb" -ge "$((M_SIZE * 3 / 1024 + 1024))" ] ||
		refuse "not enough free space in $WORK_ROOT: the package needs about three times its size ($M_SIZE bytes)"

	status downloading "Downloading $M_NAME ($M_SIZE bytes)"
	package="$WORK/$M_NAME"
	fetch "${url%/*}/$M_NAME" "$package" "$M_SIZE" 3600
	status verifying "Verifying the package"
	[ "$(file_size "$package")" = "$M_SIZE" ] || refuse "$M_NAME does not have the size recorded in the signed manifest"
	[ "$(sha256_of "$package")" = "$M_SHA" ] || refuse "$M_NAME does not match the SHA-256 in the signed manifest; refusing it"

	top="berth-control-$M_VERSION"
	extract_package "$package" "$WORK/release" "$top"
	rm -f "$package"
	stage="$WORK/release/$top"
	[ -f "$stage/SHA256SUMS" ] && [ -x "$stage/upgrade.sh" ] && [ -f "$stage/images.tar" ] && [ -f "$stage/lib.sh" ] &&
		[ -f "$stage/verify.sh" ] || refuse "the package is incomplete"
	[ "$(tr -d '[:space:]' <"$stage/VERSION")" = "$M_VERSION" ] || refuse "the package VERSION does not match the manifest"
	for must in upgrade.sh lib.sh verify.sh images.tar docker-compose.prod.yml; do
		grep -q " $must\$" "$stage/SHA256SUMS" || refuse "SHA256SUMS does not cover $must"
	done

	WCWS_UPDATE_ROLLBACK="$installed"
	set +e
	"$stage/upgrade.sh" --dir "$INSTALL_DIR" --auto-rollback
	rc=$?
	set -e
	if [ "$rc" = 0 ]; then
		return 0
	fi
	# upgrade.sh reports rolled_back or failed itself; make sure the file never stays on a half way state.
	if ! jq -e '.state | IN("healthy", "rolled_back", "failed")' "$UPDATES_DIR/status.json" >/dev/null 2>&1; then
		report_status failed "The update to $M_VERSION failed; see journalctl -u wcws-updater"
	fi
	return "$rc"
}

read_request() { # sets REQ_ID, REQ_VERSION, REQ_DIGEST; always removes the request so the path unit cannot loop
	local f="$UPDATES_DIR/request.json" ok=0
	if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(file_size "$f")" -le 4096 ]; then
		if jq -e --arg semver "$SEMVER_RE" '
			type == "object" and (keys - ["schema", "id", "version", "manifestSha256", "requestedAt"] | length == 0)
			and .schema == 1 and (.id | type == "string" and test("^[A-Za-z0-9_-]{8,64}$"))
			and (.version | type == "string" and test($semver)) and (.manifestSha256 | type == "string" and test("^[0-9a-f]{64}$"))
		' "$f" >/dev/null 2>&1; then
			ok=1
			REQ_ID="$(jq -r .id "$f")"
			REQ_VERSION="$(jq -r .version "$f")"
			REQ_DIGEST="$(jq -r .manifestSha256 "$f")"
		fi
	fi
	rm -f "$f"
	[ "$ok" = 1 ] || die "the update request is missing or malformed; ignoring it"
}

# ------------------------------------------------------------------------------------------------------------ commands

cmd_check() {
	local url="" installed order
	while [ $# -gt 0 ]; do
		case "$1" in
		--url)
			[ $# -ge 2 ] || die "--url needs a value"
			url="$2"
			shift 2
			;;
		*) die "unknown option: $1" ;;
		esac
	done
	acquire_lock || die "another update is running"
	[ -n "$url" ] || url="$(manifest_url)"
	https_url_ok "$url" || die "the manifest URL must be an https URL"
	WORK="$WORK_ROOT/check-$$"
	rm -rf "$WORK"
	mkdir -p "$WORK"
	installed="$(installed_version)"
	load_manifest "$url"
	[ "$M_CHANNEL" = "$(channel_of_env)" ] || die "the manifest is for the $M_CHANNEL channel, but this installation follows $(channel_of_env)"
	order="$(semver_cmp "$M_VERSION" "$installed")"
	printf 'installed  %s\nlatest     %s (%s channel, manifest signature verified)\n' "$installed" "$M_VERSION" "$M_CHANNEL"
	if [ "$order" != 1 ]; then
		printf 'result     up to date\n'
		return 0
	fi
	if [ "$(semver_cmp "$installed" "$M_MINFROM")" = -1 ]; then
		printf 'result     blocked: upgrade to %s or newer first\n' "$M_MINFROM"
		return 11
	fi
	printf 'result     update available%s\n\n' "$([ "$M_CRITICAL" = true ] && printf ' (marked critical)')"
	jq -r '.notes' "$M_FILE" >"$WORK/notes.txt"
	head -n 40 "$WORK/notes.txt"
	printf '\nInstall it with: sudo wcws-updater apply\n'
	return 10
}

cmd_apply() {
	local url="" want="" yes=0 downgrade=0 from_request=0 id
	while [ $# -gt 0 ]; do
		case "$1" in
		--url)
			[ $# -ge 2 ] || die "--url needs a value"
			url="$2"
			shift 2
			;;
		--version)
			[ $# -ge 2 ] || die "--version needs a value"
			want="$2"
			[[ "$want" =~ $SEMVER_RE ]] || die "--version must be a semantic version"
			shift 2
			;;
		--yes) yes=1; shift ;;
		--allow-downgrade) downgrade=1; shift ;;
		--from-request) from_request=1; shift ;;
		*) die "unknown option: $1" ;;
		esac
	done
	[ "$(id -u)" = 0 ] || die "run as root (sudo wcws-updater apply)"
	if [ "$from_request" = 1 ]; then
		# Hold the request for a while rather than failing: the path unit starts this again while the file exists.
		if ! acquire_lock; then
			say "another update is running; the request waits"
			sleep 20
			return 0
		fi
		read_request
		id="$REQ_ID"
		# Whatever the request carried, the URL and the channel come from this server, never from the request.
		apply_release "$id" "$REQ_VERSION" "$REQ_DIGEST" 0 "$url"
		return
	fi
	require_docker
	acquire_lock || die "another update is running"
	[ -n "$url" ] || url="$(manifest_url)"
	https_url_ok "$url" || die "the manifest URL must be an https URL"
	if [ "$downgrade" = 1 ]; then
		[ -n "$want" ] && [ -n "${url:-}" ] || die "--allow-downgrade needs --version and the --url of that older release's manifest"
		warn "Downgrading. Database migrations only move forward: if the older version cannot use the current schema, restore a backup from $INSTALL_DIR/backups (docs/OPERATIONS.md)."
	fi
	if [ "$yes" != 1 ]; then
		[ -t 0 ] || die "not a terminal: pass --yes to apply without asking"
		read -r -p "Download, verify and install the release published at $url? [y/N] " answer
		[[ "$answer" =~ ^[Yy]$ ]] || die "cancelled"
	fi
	apply_release "cli-$(date +%s)" "$want" "" "$downgrade" "$url"
}

cmd_unattended() {
	local url installed
	[ "$(env_get "$ENV_FILE" WCWS_UPDATE_UNATTENDED)" = true ] || {
		say "Unattended updates are off (wcws-updater auto on)"
		return 0
	}
	[ "$(id -u)" = 0 ] || die "run as root"
	acquire_lock || {
		say "another update is running; skipping"
		return 0
	}
	require_docker
	url="$(manifest_url)"
	installed="$(installed_version)"
	[[ "$installed" =~ $SEMVER_RE ]] || die "the installed version is not a semantic version"
	WORK="$WORK_ROOT/unattended-$$"
	rm -rf "$WORK"
	mkdir -p "$WORK"
	load_manifest "$url"
	[ "$M_CHANNEL" = "$(channel_of_env)" ] || die "the manifest is for the $M_CHANNEL channel, not $(channel_of_env)"
	if [ "$(semver_cmp "$M_VERSION" "$installed")" != 1 ]; then
		say "Up to date ($installed)"
		return 0
	fi
	if [ "$(semver_cmp "$installed" "$M_MINFROM")" = -1 ]; then
		warn "$M_VERSION needs $M_MINFROM first; leaving it for the operator"
		return 0
	fi
	if [ "${M_VERSION%%.*}" != "${installed%%.*}" ] && [ "$(env_get "$ENV_FILE" WCWS_UPDATE_UNATTENDED_MAJOR)" != true ]; then
		warn "$M_VERSION is a new major version; unattended updates leave it for the operator (WCWS_UPDATE_UNATTENDED_MAJOR=true allows it)"
		return 0
	fi
	say "Unattended update $installed -> $M_VERSION"
	rm -rf "$WORK"
	WORK=""
	apply_release "auto-$(date +%s)" "$M_VERSION" "$M_DIGEST" 0 "$url"
}

cmd_rollback() {
	local yes=0 dir old now_version
	while [ $# -gt 0 ]; do
		case "$1" in
		--yes) yes=1; shift ;;
		*) die "unknown option: $1" ;;
		esac
	done
	[ "$(id -u)" = 0 ] || die "run as root (sudo wcws-updater rollback)"
	require_docker
	dir="$(latest_rollback_dir)"
	[ -n "$dir" ] || die "there is no saved configuration in $INSTALL_DIR/rollback"
	old="$(env_get "$dir/.env" WCWS_VERSION)"
	now_version="$(installed_version)"
	say "Roll back from ${now_version:-unknown} to ${old:-unknown} using $dir"
	warn "Database migrations only move forward. If $now_version migrated the database in a way $old cannot use, restore the latest dump in $INSTALL_DIR/backups instead (docs/OPERATIONS.md)."
	if [ "$yes" != 1 ]; then
		[ -t 0 ] || die "not a terminal: pass --yes to roll back without asking"
		read -r -p "Roll back now? [y/N] " answer
		[[ "$answer" =~ ^[Yy]$ ]] || die "cancelled"
	fi
	acquire_lock || die "another update is running"
	WCWS_UPDATE_ID="rollback-$(date +%s)"
	export WCWS_UPDATE_STATUS_FILE="$UPDATES_DIR/status.json" WCWS_UPDATE_ID WCWS_UPDATE_FROM="$now_version" WCWS_UPDATE_TO="$old"
	WCWS_UPDATE_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	export WCWS_UPDATE_STARTED
	status restarting "Rolling back to $old"
	if rollback_release "$dir"; then
		status rolled_back "Rolled back to $old and healthy"
	else
		report_status failed "The rollback to $old did not become healthy"
		die "the rollback did not become healthy; see docker compose logs in $INSTALL_DIR"
	fi
}

cmd_status() {
	local dir
	printf 'installed  %s\n' "$(installed_version)"
	if [ -f "$UPDATES_DIR/status.json" ] && [ ! -L "$UPDATES_DIR/status.json" ] && jq -e . "$UPDATES_DIR/status.json" >/dev/null 2>&1; then
		jq -r '"last update  \(.state): \(.message) (\(.from) -> \(.to), \(.updatedAt))"' "$UPDATES_DIR/status.json"
	else
		printf 'last update  none recorded\n'
	fi
	dir="$(latest_rollback_dir)"
	if [ -n "$dir" ]; then
		printf 'rollback   available: %s (sudo wcws-updater rollback)\n' "$(env_get "$dir/.env" WCWS_VERSION)"
	else
		printf 'rollback   none saved yet\n'
	fi
	printf 'unattended %s\n' "$([ "$(env_get "$ENV_FILE" WCWS_UPDATE_UNATTENDED)" = true ] && echo on || echo off)"
}

# register: tell the control plane (through <install dir>/updates/updater.json) that the host updater is installed.
cmd_register() {
	local tmp
	mkdir -p "$UPDATES_DIR"
	tmp="$(mktemp "$UPDATES_DIR/.updater.XXXXXX")"
	jq -n --arg version "$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION" 2>/dev/null || true)" \
		--argjson unattended "$([ "$(env_get "$ENV_FILE" WCWS_UPDATE_UNATTENDED)" = true ] && echo true || echo false)" \
		--arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
		'{schema: 1, updaterVersion: $version, unattended: $unattended, registeredAt: $at}' >"$tmp"
	chmod 644 "$tmp"
	mv -f "$tmp" "$UPDATES_DIR/updater.json"
}

cmd_auto() {
	case "${1:-status}" in
	on)
		[ "$(id -u)" = 0 ] || die "run as root"
		env_set "$ENV_FILE" WCWS_UPDATE_UNATTENDED true
		cmd_register
		say "Unattended updates are on: a daily check installs new minor and patch releases of the $(channel_of_env) channel."
		;;
	off)
		[ "$(id -u)" = 0 ] || die "run as root"
		env_set "$ENV_FILE" WCWS_UPDATE_UNATTENDED false
		cmd_register
		say "Unattended updates are off."
		;;
	status) printf 'unattended %s\n' "$([ "$(env_get "$ENV_FILE" WCWS_UPDATE_UNATTENDED)" = true ] && echo on || echo off)" ;;
	*) die "usage: wcws-updater auto on|off|status" ;;
	esac
}

cmd_selftest() {
	if updater_requirements; then
		say "This host can verify release signatures ($(openssl version | head -n 1))."
	else
		die "this host cannot run the updater: install the missing tools above (docs/DEPLOY.md, Updates)"
	fi
}

# fetch-agent <dir>: the agent package that belongs to the INSTALLED version, for the local agent of a single-server
# install. It goes through the same chain as an update: the manifest signature is checked against the pinned key(s)
# before anything in it is read, the package size and SHA-256 are checked against the signed manifest, and only a
# plain package (no special files, no links that leave it) is extracted. The package is never newer or older than the
# control plane: agents do not run ahead of it. Prints nothing on stdout; the package is <dir>/<its top directory>.
cmd_fetch_agent() {
	local dest="${1:-}" url installed arch line name size sha package free_kb
	[ $# -eq 1 ] && [ -n "$dest" ] || die "usage: wcws-updater fetch-agent <directory>"
	[ "$(id -u)" = 0 ] || die "run as root (sudo wcws-updater fetch-agent DIR)"
	need curl
	need jq
	acquire_lock || die "another update is running"
	WORK="$WORK_ROOT/fetch-agent-$$"
	rm -rf "$WORK"
	mkdir -p "$WORK" "$dest"
	installed="$(installed_version)"
	arch="$(tr -d '[:space:]' <"$INSTALL_DIR/ARCH")"
	url="$(manifest_url)"
	load_manifest "$url"
	[ "$M_CHANNEL" = "$(channel_of_env)" ] || refuse "the manifest is for the $M_CHANNEL channel, but this installation follows $(channel_of_env)"
	[ "$M_VERSION" = "$installed" ] ||
		refuse "the published release is $M_VERSION but this server runs $installed; the agent package must match the control plane (run: berth update)"
	line="$(jq -r '[.artifacts[] | select(.kind == "agent")] | if length == 1 then (.[0] | [.name, (.size | tostring), .sha256] | join(" ")) else "" end' "$M_FILE")"
	[ -n "$line" ] || refuse "the signed release lists no agent package (or more than one)"
	read -r name size sha <<<"$line"
	[[ "$name" == *"-linux-$arch.tar.gz" ]] || refuse "the agent package $name is not built for this CPU ($arch)"
	[ "$size" -le "$PACKAGE_MAX" ] || refuse "the agent package is larger than $PACKAGE_MAX bytes"
	free_kb="$(df -Pk "$WORK_ROOT" | awk 'NR == 2 { print $4 }')"
	[ "$free_kb" -ge "$((size * 3 / 1024 + 1024))" ] ||
		refuse "not enough free space in $WORK_ROOT: the agent package needs about three times its size ($size bytes)"
	package="$WORK/$name"
	fetch "${url%/*}/$name" "$package" "$size" 3600
	[ "$(file_size "$package")" = "$size" ] || refuse "$name does not have the size recorded in the signed manifest"
	[ "$(sha256_of "$package")" = "$sha" ] || refuse "$name does not match the SHA-256 in the signed manifest; refusing it"
	extract_package "$package" "$dest" "${name%.tar.gz}"
	[ -f "$dest/${name%.tar.gz}/install-agent.sh" ] || refuse "the agent package has no install-agent.sh"
}

main() {
	local cmd="${1:-}"
	[ $# -eq 0 ] || shift
	case "$cmd" in
	check) cmd_check "$@" ;;
	apply) cmd_apply "$@" ;;
	unattended) cmd_unattended ;;
	rollback) cmd_rollback "$@" ;;
	status) cmd_status ;;
	auto) cmd_auto "$@" ;;
	register) cmd_register ;;
	selftest) cmd_selftest ;;
	fetch-agent) cmd_fetch_agent "$@" ;;
	-h | --help | help | "") usage ;;
	*) die "unknown command: $cmd (try wcws-updater --help)" ;;
	esac
}

main "$@"
exit
