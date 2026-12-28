# Shared body of the public bootstrap scripts (install.sh served as /install, install-agent.sh served as /agent).
# scripts/installer/render.sh copies this text into each script where the marker line stands, so every served
# script is ONE self-contained file you can read top to bottom before piping it to a shell. POSIX sh only.
#
# What it does, in order: check the host, fetch release.json and release.json.sig, verify the Ed25519 signature
# with openssl against the key pinned in this script, fetch the package the signed manifest names, check its
# size and SHA-256, unpack it into a temporary directory and run the installer inside (install.sh or
# install-agent.sh, bash). Nothing is installed by this script itself, and nothing unsigned is ever run.
#
# The calling script sets: PRODUCT, KIND (control|agent), INSTALLER (file name inside the package), BASE_URL,
# GET_URL and PUBLIC_KEYS. Values that still start with "@" were never filled in by scripts/installer/render.sh.

b_init_ui() {
	B_BOLD="" B_DIM="" B_RED="" B_GREEN="" B_YELLOW="" B_RESET="" B_OK="+" B_FAIL="x" B_WARN="!"
	if [ "$PLAIN" != 1 ] && [ -t 2 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
		B_BOLD="$(printf '\033[1m')" B_DIM="$(printf '\033[2m')" B_RED="$(printf '\033[31m')"
		B_GREEN="$(printf '\033[32m')" B_YELLOW="$(printf '\033[33m')" B_RESET="$(printf '\033[0m')"
	fi
	if [ "$PLAIN" != 1 ] && [ -t 2 ] && [ "${TERM:-dumb}" != linux ]; then
		case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
		*[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) B_OK="✔" B_FAIL="✖" B_WARN="▲" ;;
		esac
	fi
}

b_say() { printf '  %s\n' "$*" >&2; }
b_ok() { printf '  %s%s%s %s\n' "$B_GREEN" "$B_OK" "$B_RESET" "$*" >&2; }
b_warn() { printf '  %s%s%s %s\n' "$B_YELLOW" "$B_WARN" "$B_RESET" "$*" >&2; }
b_die() {
	printf '\n  %s%s %s%s\n' "$B_RED$B_BOLD" "$B_FAIL" "$1" "$B_RESET" >&2
	shift
	for b_line in "$@"; do printf '    %s\n' "$b_line" >&2; done
	printf '\n' >&2
	exit 1
}

b_usage() {
	cat <<EOF
$PRODUCT $KIND installer (bootstrap)

Downloads the latest $PRODUCT release for this server, checks its signature and checksum, and starts the
installer that ships in it. Every option is passed on to that installer, for example:

  curl -fsSL ${GET_URL:-https://get.example.com}/${B_PATH} | sudo sh -s -- --yes --accept-license $B_EXAMPLE

Options of the bootstrap itself: --plain (no colour, no animation), -h/--help.
Everything else (see the installer's --help once it runs) is handed over unchanged.
Environment: BERTH_TMPDIR (where the release is unpacked, default /var/tmp).
EOF
}

# ------------------------------------------------------------------------------------------------ host checks

b_detect_arch() {
	case "$(uname -m)" in
	x86_64 | amd64) ARCH=amd64 ;;
	aarch64 | arm64) ARCH=arm64 ;;
	*) b_die "Unsupported CPU: $(uname -m)" "$PRODUCT is built for amd64 (x86_64) and arm64 (aarch64) Linux servers." ;;
	esac
}

b_need() { command -v "$1" >/dev/null 2>&1 || b_die "$1 is required but not installed" "Install it with your package manager (for example: apt-get install $1) and run this again."; }

b_sha256() { # b_sha256 <file>: hex digest
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d' ' -f1
	else
		openssl dgst -sha256 "$1" | sed 's/^.*= //'
	fi
}

b_size() { wc -c <"$1" | tr -d '[:space:]'; }

# A fixed Ed25519 key, message and signature (the private key was discarded). If openssl verifies it, this openssl
# can do what the check below needs. Same vector as deploy/release/verify.sh (a test keeps them identical).
SELFTEST_PUBKEY='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAx7zRIJGePtNKyaqGGQTlGloY+NXWroJK4FxRW7Fcwgc=
-----END PUBLIC KEY-----'
SELFTEST_SIG='eEjAE7E2xUvHPGFFLbODb9/z2j20bDLnZ9XDFMFEhES3SqFKHb7drJhO7WeYTyHkBif8TAunwVEpHv4dtn5uAg=='

# b_ed25519_ok <message> <base64 signature file> <public key pem>: 0 only for a valid signature.
b_ed25519_ok() {
	openssl base64 -d -A -in "$2" -out "$WORK/sig.raw" 2>/dev/null || return 1
	[ "$(b_size "$WORK/sig.raw")" = 64 ] || return 1
	openssl pkeyutl -verify -pubin -inkey "$3" -rawin -in "$1" -sigfile "$WORK/sig.raw" >/dev/null 2>&1
}

b_check_openssl() {
	b_need openssl
	b_ssl="$(openssl version 2>&1 | awk 'NR == 1 { print $1, $2 }')"
	printf 'wcws-updater-selftest\n' >"$WORK/self.msg"
	printf '%s\n' "$SELFTEST_SIG" >"$WORK/self.sig"
	printf '%s\n' "$SELFTEST_PUBKEY" >"$WORK/self.pem"
	if ! b_ed25519_ok "$WORK/self.msg" "$WORK/self.sig" "$WORK/self.pem"; then
		b_die "OpenSSL here cannot verify Ed25519 signatures ($b_ssl)" \
			"Release signatures need OpenSSL 3.0 or newer (Debian 12, Ubuntu 22.04, RHEL 9 or newer have it)." \
			"Older systems: upgrade the OS or install openssl 3 from your distribution, then run this again."
	fi
	b_ok "OpenSSL can verify signatures ($b_ssl)"
}

# ------------------------------------------------------------------------------------------------- downloads

# b_fetch <url> <dest> <max bytes> <progress 0|1>
b_fetch() {
	if [ "$UNSIGNED" = 1 ]; then b_proto='=https,http,file'; else b_proto='=https'; fi
	if [ "$4" = 1 ] && [ "$PLAIN" != 1 ] && [ -t 2 ]; then
		b_quiet='--progress-bar'
	else
		b_quiet='-sS'
	fi
	# shellcheck disable=SC2086 # b_quiet holds one option
	curl -fL $b_quiet --proto "$b_proto" --tlsv1.2 --retry 3 --connect-timeout 20 --max-filesize "$3" -o "$2" "$1" ||
		b_die "Could not download $1" "Check the server's internet access and that this release exists." \
			"A 404 means no release is published for this CPU (${ARCH:-unknown})."
}

# b_verify_manifest <manifest> <signature file>: 0 when one of the pinned keys signed it.
b_verify_manifest() {
	printf '%s\n' "$PUBLIC_KEYS" | awk -v dir="$WORK" '
		/^-----BEGIN PUBLIC KEY-----$/ { n++; inkey = 1 }
		inkey { print > (dir "/pin-" n ".pem") }
		/-----END PUBLIC KEY-----/ { inkey = 0 }'
	for b_key in "$WORK"/pin-*.pem; do
		[ -f "$b_key" ] || continue
		if b_ed25519_ok "$1" "$2" "$b_key"; then return 0; fi
	done
	return 1
}

# b_manifest_value <manifest> <key>: a top level string field of the pretty printed manifest.
b_manifest_value() {
	sed -n "s/^  \"$2\": \"\\(.*\\)\",\$/\\1/p" "$1" | head -n 1
}

# b_manifest_artifact <manifest> <kind>: "name size sha256" of the artifact of that kind.
b_manifest_artifact() {
	awk -v kind="$2" '
		/^      "kind": "/ { k = $0; sub(/^      "kind": "/, "", k); sub(/",$/, "", k); cur = k; n = ""; s = "" }
		/^      "name": "/ { n = $0; sub(/^      "name": "/, "", n); sub(/",$/, "", n) }
		/^      "size": / { s = $0; sub(/^      "size": /, "", s); sub(/,$/, "", s) }
		/^      "sha256": "/ { h = $0; sub(/^      "sha256": "/, "", h); sub(/"$/, "", h); if (cur == kind) { print n, s, h; exit } }
	' "$1"
}

b_free_kb() { df -Pk "$1" | awk 'NR == 2 { print $4 }'; }

# ------------------------------------------------------------------------------------------------------ main

# shellcheck disable=SC2329 # runs from the EXIT trap
b_cleanup() { [ -z "${WORK:-}" ] || rm -rf "$WORK"; }

b_main() {
	PLAIN=0
	B_PATH=install B_EXAMPLE="--domain app.example.com --email you@example.com"
	[ "$KIND" != agent ] || { B_PATH=agent B_EXAMPLE="--runtime docker"; }
	for b_arg in "$@"; do
		case "$b_arg" in
		--plain) PLAIN=1 ;;
		-h | --help)
			b_usage
			exit 0
			;;
		esac
	done
	b_init_ui
	printf '\n  %s%s%s  %s%s%s\n\n' "$B_BOLD" "$PRODUCT" "$B_RESET" "$B_DIM" "$KIND installer" "$B_RESET" >&2

	# A template that nobody rendered has no key to trust. Only the developer escape hatch may run it.
	UNSIGNED=0
	case "$PUBLIC_KEYS" in
	*"BEGIN PUBLIC KEY"*) ;;
	*)
		[ "${BERTH_ALLOW_UNSIGNED:-0}" = 1 ] || b_die "This installer has no release key built in" \
			"It is an unfinished template, not a published installer. Download the real one from the official site." \
			"(Developers testing locally can set BERTH_ALLOW_UNSIGNED=1, which skips the signature check.)"
		UNSIGNED=1
		b_warn "BERTH_ALLOW_UNSIGNED=1: the signature check is OFF. Never use this on a real server."
		;;
	esac
	EFFECTIVE_BASE="$BASE_URL"
	case "$BASE_URL" in
	"" | @*)
		[ "$UNSIGNED" = 1 ] && [ -n "${BERTH_BASE_URL:-}" ] ||
			b_die "This installer does not know where releases are published" \
				"It is an unfinished template. Download the real one from the official site."
		EFFECTIVE_BASE="$BERTH_BASE_URL"
		;;
	esac
	EFFECTIVE_BASE="${EFFECTIVE_BASE%/}"
	[ "$UNSIGNED" = 1 ] || case "$EFFECTIVE_BASE" in https://*) ;; *) b_die "The release URL must be https" ;; esac

	[ "$(uname -s)" = Linux ] || b_die "This installer is for Linux servers" "This machine is $(uname -s)."
	[ "$(id -u)" = 0 ] || b_die "Run it as root" "curl -fsSL ${GET_URL:-https://get.example.com}/${B_PATH:-install} | sudo sh"
	b_detect_arch
	b_ok "Linux $(uname -m) ($ARCH)"
	b_need curl
	b_need tar
	b_need gzip
	b_need awk
	b_need bash
	WORK="$(mktemp -d "${BERTH_TMPDIR:-/var/tmp}/berth-install.XXXXXX")" ||
		b_die "Cannot create a temporary directory in ${BERTH_TMPDIR:-/var/tmp}" "Set BERTH_TMPDIR to a writable directory with a few GB free."
	trap b_cleanup EXIT
	trap 'exit 130' INT TERM
	chmod 0700 "$WORK"
	if [ "$UNSIGNED" = 1 ]; then b_warn "skipping the OpenSSL check (unsigned test mode)"; else b_check_openssl; fi

	# One manifest per CPU: release.json is amd64, release-arm64.json is arm64.
	MANIFEST_NAME=release.json
	[ "$ARCH" = amd64 ] || MANIFEST_NAME="release-$ARCH.json"
	b_fetch "$EFFECTIVE_BASE/$MANIFEST_NAME" "$WORK/release.json" 262144 0
	if [ "$UNSIGNED" = 1 ]; then
		b_warn "release signature NOT checked"
	else
		b_fetch "$EFFECTIVE_BASE/$MANIFEST_NAME.sig" "$WORK/release.json.sig" 4096 0
		b_verify_manifest "$WORK/release.json" "$WORK/release.json.sig" ||
			b_die "The release signature is not valid" \
				"Nothing was installed. The file may be damaged, tampered with, or signed with a different key." \
				"If this keeps happening, get the installer again from the official site."
		b_ok "Release signature verified"
	fi

	b_product="$(b_manifest_value "$WORK/release.json" product)"
	b_version="$(b_manifest_value "$WORK/release.json" version)"
	b_channel="$(b_manifest_value "$WORK/release.json" channel)"
	[ "$b_product" = wcws-control ] || b_die "The manifest is for another product ($b_product)"
	printf '%s\n' "$b_version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || b_die "The manifest has no valid version"
	b_expires="$(b_manifest_value "$WORK/release.json" expiresAt)"
	if [ -n "$b_expires" ] && [ "$(expr "$(printf '%s' "$b_expires" | cut -c1-19)" \< "$(date -u +%Y-%m-%dT%H:%M:%S)")" = 1 ]; then
		b_die "This release manifest has expired ($b_expires)" "Get the latest installer from the official site."
	fi
	b_ok "$PRODUCT $b_version ($b_channel) for $ARCH"

	# shellcheck disable=SC2046 # three plain words: name, size, sha256
	set -- $(b_manifest_artifact "$WORK/release.json" "$KIND") "$@"
	[ $# -ge 3 ] && [ -n "$1" ] || b_die "The release has no $KIND package"
	b_name="$1" b_bytes="$2" b_hash="$3"
	shift 3
	printf '%s\n' "$b_name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' || b_die "The manifest names an invalid package"
	printf '%s\n' "$b_bytes" | grep -Eq '^[0-9]{1,12}$' || b_die "The manifest has an invalid package size"
	printf '%s\n' "$b_hash" | grep -Eq '^[0-9a-f]{64}$' || b_die "The manifest has an invalid package checksum"
	case "$b_name" in
	*"-linux-$ARCH.tar.gz") ;;
	*) b_die "The $KIND package '$b_name' is not built for $ARCH" "This release does not support this server's CPU ($ARCH)." ;;
	esac

	b_kb=$((b_bytes * 5 / 2048 + 204800))
	[ "$(b_free_kb "$WORK")" -ge "$b_kb" ] ||
		b_die "Not enough free disk space in $(dirname "$WORK")" "About $((b_kb / 1024)) MB are needed to download and unpack the release." \
			"Free some space or set BERTH_TMPDIR to a bigger disk."

	if [ "$b_bytes" -ge 1048576 ]; then b_pretty="$((b_bytes / 1048576)) MB"; else b_pretty="$((b_bytes / 1024 + 1)) KB"; fi
	b_say "Downloading $b_name ($b_pretty)"
	b_fetch "$EFFECTIVE_BASE/$b_name" "$WORK/$b_name" "$((b_bytes + 1048576))" 1
	[ "$(b_size "$WORK/$b_name")" = "$b_bytes" ] || b_die "The download has the wrong size" "Expected $b_bytes bytes. Nothing was installed."
	[ "$(b_sha256 "$WORK/$b_name")" = "$b_hash" ] || b_die "The download does not match its checksum" "Nothing was installed. Try again; if it repeats, the file was altered."
	b_ok "Package checksum verified"

	b_top="${b_name%.tar.gz}"
	[ "$KIND" != control ] || b_top="berth-control-$b_version"
	tar -tzf "$WORK/$b_name" >"$WORK/list.txt" 2>/dev/null || b_die "The package cannot be read"
	b_bad="$(awk -v top="$b_top" '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ || !($0 == top "/" || index($0, top "/") == 1) { print; exit }' "$WORK/list.txt")"
	[ -z "$b_bad" ] || b_die "The package contains an unexpected path ($b_bad)" "Nothing was extracted."
	mkdir "$WORK/pkg"
	tar -xzf "$WORK/$b_name" -C "$WORK/pkg" || b_die "Could not unpack the package"
	rm -f "$WORK/$b_name"
	[ -f "$WORK/pkg/$b_top/$INSTALLER" ] || b_die "The package has no $INSTALLER"
	b_ok "Unpacked"

	# The control plane's host updater needs to know where releases live; the installer stores it in .env.
	if [ "$KIND" = control ]; then
		b_has_url=0
		for b_arg in "$@"; do [ "$b_arg" != --update-url ] || b_has_url=1; done
		[ "$b_has_url" = 1 ] || set -- --update-url "$EFFECTIVE_BASE/$MANIFEST_NAME" "$@"
	fi
	case "$GET_URL" in "" | @*) ;; *) BERTH_GET_URL="$GET_URL" && export BERTH_GET_URL ;; esac
	export BERTH_BOOTSTRAPPED=1

	# Prompts need a terminal. Under `curl | sudo sh` stdin is the pipe, so hand the installer the real terminal.
	b_input=/dev/null
	if [ -t 0 ]; then
		b_input=/dev/stdin
	elif (: </dev/tty) 2>/dev/null; then
		b_input=/dev/tty
	fi
	[ "$PLAIN" != 1 ] || set -- --plain "$@"
	printf '\n' >&2
	b_rc=0
	(cd "$WORK/pkg/$b_top" && exec bash "./$INSTALLER" "$@" <"$b_input") || b_rc=$?
	exit "$b_rc"
}
