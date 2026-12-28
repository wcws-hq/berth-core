#!/usr/bin/env bash
# shellcheck disable=SC2016 # the stubs are written as single quoted scripts on purpose
# Tests for the Berth installers, with no server and no Docker daemon: every external command (curl, docker, uname, id,
# systemctl, ufw, ss, ...) is a stub on PATH, and every path the installers write to is redirected into a temp directory.
#
#   scripts/installer/tests/run.sh            all tests
#   scripts/installer/tests/run.sh licence    only tests whose name contains "licence"
#   KEEP=1 scripts/installer/tests/run.sh     keep the temp directory (it holds the terminal transcripts in transcripts/)
#
# Needs: bash, openssl 3+, node (release-tool.mjs signs the test manifests), jq, tar, script(1) for the terminal tests.
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 2
FILTER="${1:-}"
T="$(mktemp -d)"
[ -n "${KEEP:-}" ] || trap 'rm -rf "$T"' EXIT
BIN="$T/bin"
SITE="$T/site"
PKGS="$T/pkgs"
mkdir -p "$BIN" "$SITE" "$PKGS" "$T/tmp" "$T/transcripts"
PASSED=0
FAILED=0
CURRENT=""

pass() { PASSED=$((PASSED + 1)); }
fail() {
	FAILED=$((FAILED + 1))
	printf '  FAIL [%s] %s\n' "$CURRENT" "$*"
}
assert_rc() { # assert_rc <expected> <desc>
	if [ "$RC" = "$1" ]; then pass; else
		fail "$2: exit $RC, expected $1"
		printf '%s\n' "$OUT" | tail -n 15 | sed 's/^/      | /'
	fi
}
assert_nonzero() { if [ "$RC" != 0 ]; then pass; else
	fail "$1: expected a failure, got exit 0"
	printf '%s\n' "$OUT" | tail -n 15 | sed 's/^/      | /'
fi; }
assert_has() { # assert_has <text> <desc>
	if printf '%s' "$OUT" | grep -qF -- "$1"; then pass; else
		fail "$2: output lacks '$1'"
		printf '%s\n' "$OUT" | tail -n 15 | sed 's/^/      | /'
	fi
}
assert_lacks() {
	if printf '%s' "$OUT" | grep -qF -- "$1"; then fail "$2: output has '$1'"; else pass; fi
}
assert_file() { if [ -e "$1" ]; then pass; else fail "$2: $1 does not exist"; fi; }
assert_no_file() { if [ ! -e "$1" ]; then pass; else fail "$2: $1 exists"; fi; }
assert_grep() { # assert_grep <file> <text> <desc>
	if grep -qF -- "$2" "$1" 2>/dev/null; then pass; else fail "$3: $1 lacks '$2'"; fi
}
assert_no_grep() { if grep -qF -- "$2" "$1" 2>/dev/null; then fail "$3: $1 has '$2'"; else pass; fi; }
assert_plain() { # assert_plain <desc>: no escape codes and nothing outside ASCII in $OUT
	if printf '%s' "$OUT" | LC_ALL=C grep -q "$(printf '\033')"; then fail "$1: has terminal escape codes"; else pass; fi
	if printf '%s' "$OUT" | LC_ALL=C grep -q '[^[:print:][:space:]]'; then fail "$1: has non-ASCII characters"; else pass; fi
}

# ------------------------------------------------------------------------------------------------------ stubs

write_stub() { # write_stub <name> <body...>
	local name="$1"
	shift
	printf '#!/bin/sh\n%s\n' "$*" >"$BIN/$name"
	chmod +x "$BIN/$name"
}

make_stubs() {
	write_stub uname 'case "$1" in -s) echo Linux ;; -m) echo "${STUB_ARCH:-x86_64}" ;; *) echo Linux ;; esac'
	write_stub id 'case "$1" in -u) echo "${STUB_UID:-0}" ;; -un) echo root ;; *) exec /usr/bin/id "$@" ;; esac'
	write_stub sleep 'exec /bin/sleep 0.02'
	write_stub chown 'exit 0'
	write_stub hostname 'echo "${STUB_LOCAL_IP:-203.0.113.10}"'
	write_stub getent 'if [ "$1" = ahostsv4 ]; then [ -n "${STUB_DNS_IP-203.0.113.10}" ] && echo "${STUB_DNS_IP-203.0.113.10} STREAM $2"; exit 0; fi; if [ "$1" = group ]; then echo docker:x:999:; exit 0; fi; exit 2'
	write_stub ss 'echo "State Recv-Q Send-Q Local:Port Peer:Port"; for p in $STUB_LISTEN; do echo "LISTEN 0 4096 0.0.0.0:$p 0.0.0.0:*"; done'
	write_stub useradd 'echo "useradd $*" >>"$STUB_LOG"'
	write_stub setpriv 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"'
	write_stub journalctl 'exit 0'
	write_stub userdel 'echo "userdel $*" >>"$STUB_LOG"'
	# install: drop -o/-g (the test user is not root) and run the real one.
	cat >"$BIN/install" <<'EOF'
#!/bin/sh
args=""
while [ $# -gt 0 ]; do
	case "$1" in -o | -g) shift 2 ;; *) args="$args '$1'"; shift ;; esac
done
case "$args" in *.berth-control.yml.new*) [ -z "$STUB_ROUTE_DIR_READONLY" ] || { echo "install: cannot create regular file: Read-only file system" >&2; exit 1; } ;; esac
eval "exec /usr/bin/install $args"
EOF
	chmod +x "$BIN/install"
	cat >"$BIN/curl" <<'EOF'
#!/bin/sh
# Serves $STUB_SITE/<basename of the URL>; logs the URL. Understands -o <file>.
out=""; url=""
while [ $# -gt 0 ]; do
	case "$1" in
	-o) out="$2"; shift 2 ;;
	--proto | --max-filesize | --retry | --connect-timeout | --max-time) shift 2 ;;
	-*) shift ;;
	*) url="$1"; shift ;;
	esac
done
echo "curl $url" >>"$STUB_LOG"
case "$url" in
https://api.ipify.org*) printf '%s' "${STUB_PUBLIC_IP:-203.0.113.10}"; exit 0 ;;
esac
f="$STUB_SITE/$(basename "$url")"
[ -f "$f" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
if [ -n "$out" ]; then cp "$f" "$out"; else cat "$f"; fi
EOF
	chmod +x "$BIN/curl"
	cat >"$BIN/docker" <<'EOF'
#!/bin/sh
echo "docker $*" >>"$STUB_LOG"
case "$1" in
--version) echo "Docker version 27.1.1, build deadbeef" ;;
info) [ -z "$STUB_DOCKER_DOWN" ] || exit 1 ;;
load) ;;
image) ;;
inspect) echo healthy ;;
run)
	# The route file helper: the real one copies inside a container; here the mounted directory is a host path.
	src=""; dst=""
	for a in "$@"; do case "$a" in *:/src:ro) src="${a%:/src:ro}" ;; *:/dst) dst="${a%:/dst}" ;; esac; done
	[ -z "$src" ] || cp "$src" "$dst/berth-control.yml"
	;;
container)
	# docker container inspect <name>: only the Berth edge proxy is ever asked for.
	[ -n "$STUB_EDGE_PROXY" ] || exit 1
	;;
network)
	case "$2" in
	inspect)
		[ -n "$STUB_EDGE_NETWORK" ] || exit 1
		echo "${STUB_EDGE_NETWORK_PROJECT-}"
		;;
	esac
	;;
compose)
	shift
	case "$1" in
	version) [ -n "$STUB_NO_COMPOSE" ] && exit 1; echo 2.29.1 ;;
	*)
		case " $* " in
		*" enroll-local "*)
			[ -z "$STUB_SETUP_PENDING" ] || { echo "setup pending" >&2; exit 11; }
			[ -z "$STUB_ENROLLED" ] || { echo "already enrolled" >&2; exit 10; }
			echo "$STUB_GOOD_TOKEN"
			exit 0
			;;
		*" local-node-status "*) echo "${STUB_NODE_STATE:-ready} ${STUB_NODE_SERVICES:-0}"; exit 0 ;;
		*" remove-local-node "*) echo deleted; exit 0 ;;
		esac
		for a in "$@"; do
			case "$a" in
			-q) echo cid123; exit 0 ;;
			setup-token) echo "https://app.example.com/setup?token=abc123"; exit 0 ;;
			esac
		done
		;;
	esac
	;;
esac
exit 0
EOF
	chmod +x "$BIN/docker"
	write_stub systemctl 'echo "systemctl $*" >>"$STUB_LOG"; case "$1" in restart) touch "$STUB_LOG.restarted" ;; is-active) [ -f "$STUB_LOG.restarted" ] || exit 3 ;; esac; exit 0'
	write_stub ufw 'echo "ufw $*" >>"$STUB_LOG"; if [ "$1" = status ]; then echo "Status: ${STUB_UFW:-inactive}"; [ -z "$STUB_UFW_RULES" ] || printf "%s\n" "$STUB_UFW_RULES"; fi; exit 0'
	write_stub firewall-cmd 'echo "firewall-cmd $*" >>"$STUB_LOG"; case "$1" in --state) [ -n "$STUB_FIREWALLD" ] && echo running || { echo "not running"; exit 252; } ;; --query-port=*) exit 1 ;; esac; exit 0'
	write_stub apt-get 'echo "apt-get $*" >>"$STUB_LOG"; case "$*" in *install*) cp "$STUB_DOCKER_SRC" "$STUB_BIN/docker" ;; esac; exit 0'
	write_stub apt-cache 'echo "apt-cache $*" >>"$STUB_LOG"; echo "$2:"; echo "  Candidate: ${STUB_APT_CANDIDATE:-(none)}"'
	write_stub git 'echo "git $*" >>"$STUB_LOG"; exit 0'
	cp "$BIN/docker" "$T/docker.src"
}

reset_env() {
	: >"$T/calls.log"
	rm -f "$T/calls.log.restarted"
	rm -rf "$T/opt" "$T/units" "$T/usrbin" "$T/run-systemd"
	mkdir -p "$T/units" "$T/usrbin" "$T/run-systemd"
	rm -f "$BIN/docker"
	cp "$T/docker.src" "$BIN/docker"
	printf 'ID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04 LTS"\n' >"$T/os-release"
	printf 'MemTotal:        4000000 kB\n' >"$T/meminfo"
	unset STUB_ARCH STUB_UID STUB_LISTEN STUB_DOCKER_DOWN STUB_NO_COMPOSE STUB_DNS_IP STUB_PUBLIC_IP STUB_UFW STUB_UFW_RULES \
		STUB_FIREWALLD STUB_APT_CANDIDATE NO_COLOR
}

# Environment every run gets. Nothing here points at the real system.
run_env() {
	env PATH="$BIN:$PATH" HOME="$T/home" TERM=xterm \
		STUB_LOG="$T/calls.log" STUB_SITE="$SITE" STUB_BIN="$BIN" STUB_DOCKER_SRC="$T/docker.src" \
		BERTH_OS_RELEASE_FILE="$T/os-release" BERTH_MEMINFO_FILE="$T/meminfo" BERTH_SYSTEMD_DIR="$T/run-systemd" \
		BERTH_UNIT_DIR="$T/units" BERTH_BIN_DIR="$T/usrbin" BERTH_TMPDIR="$T/tmp" \
		STUB_ARCH="${STUB_ARCH:-}" STUB_UID="${STUB_UID:-}" STUB_LISTEN="${STUB_LISTEN:-}" STUB_DOCKER_DOWN="${STUB_DOCKER_DOWN:-}" \
		STUB_NO_COMPOSE="${STUB_NO_COMPOSE:-}" STUB_DNS_IP="${STUB_DNS_IP-203.0.113.10}" STUB_PUBLIC_IP="${STUB_PUBLIC_IP:-}" \
		STUB_UFW="${STUB_UFW:-}" STUB_UFW_RULES="${STUB_UFW_RULES:-}" STUB_FIREWALLD="${STUB_FIREWALLD:-}" \
		STUB_APT_CANDIDATE="${STUB_APT_CANDIDATE:-}" ${NO_COLOR:+NO_COLOR=$NO_COLOR} "$@"
}

# ---------------------------------------------------------------------------------------------------- fixtures

sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

write_sums() { (cd "$1" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r f; do sha_of "$f"; done >"$T/sums.tmp" && mv "$T/sums.tmp" SHA256SUMS); }

# build_control <version> <arch>: a control plane package directory with the real scripts and dummy images.
build_control() {
	local v="$1" arch="$2" d
	d="$PKGS/$2/berth-control-$1"
	rm -rf "$d"
	mkdir -p "$d/traefik" "$d/systemd"
	cp deploy/release/install.sh deploy/release/upgrade.sh deploy/release/wcws-updater.sh deploy/release/berth.sh deploy/release/uninstall.sh \
		deploy/release/lib.sh deploy/release/verify.sh deploy/release/README.md "$d/"
	printf '#!/usr/bin/env bash\necho "backup ran" >>"$WCWS_INSTALL_DIR/backup.log"\n' >"$d/backup-db.sh"
	cp scripts/installer/ui.sh "$d/ui.sh"
	cp LICENSE NOTICE THIRD_PARTY_NOTICES.md "$d/"
	cp deploy/.env.prod.example "$d/.env.example"
	printf 'name: wcws-control\nservices: {}\n' >"$d/docker-compose.prod.yml"
	printf 'x: 1\n' >"$d/traefik/dynamic.yml"
	cp deploy/docker-compose.single-server.yml "$d/docker-compose.single-server.yml"
	cp deploy/traefik/dynamic.single-server.yml "$d/traefik/dynamic.single-server.yml"
	cp deploy/release/systemd/* "$d/systemd/"
	cp "$T/key.pub" "$d/release-public-key.pem"
	printf 'dummy images\n' >"$d/images.tar"
	printf '%s\n' "$v" >"$d/VERSION"
	printf '%s\n' "$arch" >"$d/ARCH"
	chmod +x "$d"/*.sh
	write_sums "$d"
}

# build_agent <version> <arch>: an agent package with a fake node that answers --help and enroll.
build_agent() {
	local v="$1" arch="$2" d
	d="$PKGS/$2/berth-agent-$1-linux-$2"
	rm -rf "$d"
	mkdir -p "$d/node/bin" "$d/app/node_modules"
	cp deploy/agent/install-agent.sh deploy/agent/uninstall-agent.sh deploy/agent/wcws-agent-swap.sh deploy/agent/wcws-agent.service \
		deploy/agent/wcws-agent-swap.path deploy/agent/wcws-agent-swap.service deploy/release/verify.sh "$d/"
	cp scripts/installer/ui.sh "$d/ui.sh"
	cp LICENSE NOTICE THIRD_PARTY_NOTICES.md "$d/"
	cp "$T/key.pub" "$d/release-public-key.pem"
	printf 'agent bundle\n' >"$d/app/main.mjs"
	cat >"$d/node/bin/node" <<'EOF'
#!/bin/sh
echo "node $*" >>"$STUB_LOG"
case "$*" in
*enroll*)
	[ -n "$WCWS_JOIN_TOKEN" ] || { echo "no token" >&2; exit 1; }
	[ "$WCWS_JOIN_TOKEN" = "$STUB_GOOD_TOKEN" ] || { echo "token rejected" >&2; exit 1; }
	mkdir -p "$STUB_DATA/agent" && echo '{}' >"$STUB_DATA/agent/agent.json" ;;
esac
exit 0
EOF
	printf 'MIT\n' >"$d/node/LICENSE"
	printf '%s\n' "$v" >"$d/VERSION"
	printf '%s\n' "$arch" >"$d/ARCH"
	printf 'node v0 linux-x64\n' >"$d/NODE-VERSION"
	printf 'readme\n' >"$d/README.md"
	chmod +x "$d"/*.sh "$d/node/bin/node"
	write_sums "$d"
}

# publish <arch> <version>: tarballs of both packages and a manifest signed by the test key.
publish() {
	local arch="$1" v="$2" name=release.json
	[ "$arch" = amd64 ] || name="release-$arch.json"
	build_control "$v" "$arch"
	build_agent "$v" "$arch"
	tar -czf "$SITE/berth-control-$v-linux-$arch.tar.gz" -C "$PKGS/$arch" "berth-control-$v"
	tar -czf "$SITE/berth-agent-$v-linux-$arch.tar.gz" -C "$PKGS/$arch" "berth-agent-$v-linux-$arch"
	rm -f "$SITE/$name" "$SITE/$name.sig"
	node scripts/release-tool.mjs manifest --dir "$SITE" --version "$v" --kind control --file "$SITE/berth-control-$v-linux-$arch.tar.gz" --name "$name" >/dev/null
	node scripts/release-tool.mjs manifest --dir "$SITE" --version "$v" --kind agent --file "$SITE/berth-agent-$v-linux-$arch.tar.gz" --name "$name" >/dev/null
	node scripts/release-tool.mjs sign --key "$T/key" --pin "$T/key.pub" --file "$SITE/$name" >/dev/null
}

render() { # render <dir> [extra env...]: the published bootstrap scripts, with the test key and URLs filled in
	BERTH_RELEASE_BASE_URL=https://releases.example.test/berth BERTH_GET_URL=https://get.example.test \
		BERTH_PUBLIC_KEY_FILE="$T/key.pub" scripts/installer/render.sh "$1" >/dev/null 2>&1
}

# run <cmd...>: run with the test environment, capture $OUT and $RC (stdin closed, so no terminal).
run() {
	OUT="$(run_env "$@" 2>&1 </dev/null)"
	RC=$?
}
# run_tty <input spec> <cmd...>: run on a pseudo terminal with answers typed one per second. $1 is "answer1|answer2|...".
run_tty() {
	local answers="$1" log
	log="$T/transcripts/$CURRENT-$(date +%s%N 2>/dev/null || date +%s).txt"
	shift
	(
		sleep 1
		IFS='|' read -r -a parts <<<"$answers"
		for a in "${parts[@]+"${parts[@]}"}"; do
			printf '%s\n' "$a"
			sleep 1
		done
		sleep 1
	) | script -q "$log" env PATH="$BIN:$PATH" HOME="$T/home" "${TTY_TERM:-TERM=xterm-256color}" LANG=en_US.UTF-8 \
		STUB_LOG="$T/calls.log" STUB_SITE="$SITE" STUB_BIN="$BIN" STUB_DOCKER_SRC="$T/docker.src" STUB_GOOD_TOKEN=good-token-0123456789 \
		STUB_DATA="$T/agentdata" STUB_DNS_IP=203.0.113.10 \
		BERTH_OS_RELEASE_FILE="$T/os-release" BERTH_MEMINFO_FILE="$T/meminfo" BERTH_SYSTEMD_DIR="$T/run-systemd" \
		BERTH_UNIT_DIR="$T/units" BERTH_BIN_DIR="$T/usrbin" BERTH_TMPDIR="$T/tmp" ${NO_COLOR:+NO_COLOR=$NO_COLOR} "$@" >/dev/null 2>&1
	RC=$?
	OUT="$(tr -d '\r\004\010' <"$log")"
	LAST_TRANSCRIPT="$log"
}

PKG() { printf '%s/amd64/berth-control-%s' "$PKGS" "$1"; }

install_args() { printf '%s\n' --dir "$T/opt" --domain app.example.com --email me@example.com; }

# Run the packaged control plane installer straight from a package directory.
installer() { # installer <version> <arch dir> [args...]
	local v="$1" arch="$2"
	shift 2
	run bash "$PKGS/$arch/berth-control-$v/install.sh" "$@"
}

# ------------------------------------------------------------------------------------------------------- tests

should_run() { [ -z "$FILTER" ] || [[ "$1" == *"$FILTER"* ]]; }
test_case() { # test_case <name> <function>
	should_run "$1" || return 0
	CURRENT="$1"
	printf '* %s\n' "$1"
	reset_env
	"$2"
}

t_bootstrap_template_refuses() {
	# The repository now pins the real release key, so the unfinished-template case needs its own keyless file.
	printf 'no key here\n' >"$T/nokey.pem"
	BERTH_PUBLIC_KEY_FILE="$T/nokey.pem" BERTH_RELEASE_BASE_URL=https://releases.example.test/berth scripts/installer/render.sh "$T/tpl" >/dev/null 2>&1
	run sh "$T/tpl/install"
	assert_nonzero "a template without a key"
	assert_has "no release key built in" "placeholder key refused"
	assert_no_grep "$T/calls.log" "curl " "nothing downloaded"
	run sh "$T/tpl/agent"
	assert_nonzero "agent template without a key"
	# Unsigned test mode needs the explicit variable and a base URL.
	run env BERTH_ALLOW_UNSIGNED=1 sh "$T/tpl/install"
	assert_nonzero "unsigned mode with no base url"
	run env BERTH_ALLOW_UNSIGNED=1 BERTH_BASE_URL=https://releases.example.test/berth sh "$T/rendered/install" --help
	assert_rc 0 "help"
	assert_has "--accept-license" "help names the licence flag"
}

t_bootstrap_unsigned_mode() {
	render "$T/rendered"
	printf 'no key here\n' >"$T/nokey.pem"
	BERTH_PUBLIC_KEY_FILE="$T/nokey.pem" BERTH_RELEASE_BASE_URL=https://releases.example.test/berth scripts/installer/render.sh "$T/tpl2" >/dev/null 2>&1
	run env BERTH_ALLOW_UNSIGNED=1 BERTH_BASE_URL=https://releases.example.test/berth sh "$T/tpl2/install" \
		--dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "unsigned test mode installs"
	assert_has "signature check is OFF" "loudly unsigned"
}

t_bootstrap_signed_happy_path() {
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "signed install"
	assert_has "Release signature verified" "signature verified"
	assert_has "Package checksum verified" "checksum verified"
	assert_has "Berth 1.2.3 (stable) for amd64" "version and arch shown"
	assert_grep "$T/calls.log" "curl https://releases.example.test/berth/release.json" "fetched the amd64 manifest"
	assert_grep "$T/opt/.env" "WCWS_UPDATE_MANIFEST_URL=https://releases.example.test/berth/release.json" "update URL stored"
	assert_has "curl -fsSL https://get.example.test/agent | sudo sh" "agent one-liner shown"
	assert_file "$T/opt/license-accepted" "licence record"
}

t_bootstrap_tampered_manifest() {
	local keep="$T/tamper"
	mkdir -p "$keep"
	cp "$SITE/release.json" "$keep/release.json"
	sed 's/"version": "1.2.3"/"version": "9.9.9"/' "$keep/release.json" >"$SITE/release.json"
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	cp "$keep/release.json" "$SITE/release.json"
	assert_nonzero "tampered manifest"
	assert_has "release signature is not valid" "refused with a clear message"
	assert_no_file "$T/opt/.env" "nothing installed"
	assert_no_grep "$T/calls.log" "berth-control-" "package never downloaded"
}

t_bootstrap_unsigned_manifest() {
	mv "$SITE/release.json.sig" "$T/sig.bak"
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	mv "$T/sig.bak" "$SITE/release.json.sig"
	assert_nonzero "missing signature"
	assert_has "Could not download" "no signature, no install"
	assert_no_file "$T/opt/.env" "nothing installed"
}

t_bootstrap_wrong_key() {
	node scripts/release-tool.mjs keygen "$T/other" >/dev/null 2>&1
	cp "$SITE/release.json.sig" "$T/sig.bak"
	# Sign the real manifest with a key that is not the pinned one (bypass the pin check by signing with node directly).
	node -e '
		const c = require("node:crypto"), fs = require("node:fs");
		const key = c.createPrivateKey(fs.readFileSync(process.argv[1]));
		fs.writeFileSync(process.argv[3], c.sign(null, fs.readFileSync(process.argv[2]), key).toString("base64") + "\n");
	' "$T/other" "$SITE/release.json" "$SITE/release.json.sig"
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	cp "$T/sig.bak" "$SITE/release.json.sig"
	assert_nonzero "wrong signing key"
	assert_has "release signature is not valid" "another key's signature is refused"
}

t_bootstrap_tampered_package() {
	cp "$SITE/berth-control-1.2.3-linux-amd64.tar.gz" "$T/pkg.bak"
	printf 'junk' >>"$SITE/berth-control-1.2.3-linux-amd64.tar.gz"
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	cp "$T/pkg.bak" "$SITE/berth-control-1.2.3-linux-amd64.tar.gz"
	assert_nonzero "altered package"
	assert_has "wrong size" "size mismatch refused"
	assert_no_file "$T/opt/.env" "nothing installed"
	# Same size, different content: the checksum catches it.
	local size
	size="$(wc -c <"$SITE/berth-control-1.2.3-linux-amd64.tar.gz" | tr -d ' ')"
	head -c "$size" /dev/zero >"$SITE/berth-control-1.2.3-linux-amd64.tar.gz"
	run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	cp "$T/pkg.bak" "$SITE/berth-control-1.2.3-linux-amd64.tar.gz"
	assert_nonzero "same size, other content"
	assert_has "does not match its checksum" "checksum mismatch refused"
}

t_bootstrap_arch_handling() {
	# arm64 server, only amd64 published: a clear message, nothing installed.
	STUB_ARCH=aarch64 run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "arm64 without an arm64 release"
	assert_has "Could not download https://releases.example.test/berth/release-arm64.json" "asked for the arm64 manifest"
	assert_has "no release is published for this CPU" "explains the 404"
	# Unsupported CPU.
	STUB_ARCH=riscv64 run sh "$T/rendered/install"
	assert_nonzero "riscv64"
	assert_has "Unsupported CPU: riscv64" "unsupported CPU named"
	# arm64 published: picked up and the installer gets the arm64 package.
	publish arm64 1.2.3
	STUB_ARCH=aarch64 run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "arm64 install"
	assert_has "for arm64" "arm64 chosen"
	assert_grep "$T/opt/ARCH" "arm64" "arm64 package installed"
	assert_grep "$T/opt/.env" "release-arm64.json" "arm64 update URL"
	# An amd64 package behind an arm64 manifest is refused.
	cp "$SITE/release.json" "$SITE/release-arm64.json"
	cp "$SITE/release.json.sig" "$SITE/release-arm64.json.sig"
	rm -rf "$T/opt"
	STUB_ARCH=aarch64 run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "amd64 package for an arm64 host"
	assert_has "is not built for arm64" "package arch checked"
	publish arm64 1.2.3
	publish amd64 1.2.3
	# The packaged installer refuses a CPU mismatch on its own, too.
	STUB_ARCH=aarch64 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "installer arch mismatch"
	assert_has "this server is arm64, this release is built for amd64" "mismatch explained"
}

t_bootstrap_not_root() {
	STUB_UID=1000 run sh "$T/rendered/install"
	assert_nonzero "not root"
	assert_has "Run it as root" "asks for sudo"
	assert_no_grep "$T/calls.log" "curl " "nothing downloaded before the root check"
}

t_bootstrap_plain_output() {
	run sh "$T/rendered/install" --plain --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "plain install"
	assert_plain "bootstrap and installer output with --plain"
	NO_COLOR=1 run sh "$T/rendered/install" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "NO_COLOR install"
	assert_plain "output with NO_COLOR and no terminal"
}

t_licence_required() {
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes
	assert_nonzero "no licence flag, no terminal"
	assert_has "The licence must be accepted" "licence acceptance required"
	assert_has "--accept-license" "names the flag"
	assert_no_file "$T/opt" "nothing created"
	assert_no_grep "$T/calls.log" "docker load" "nothing loaded"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --accept-license
	assert_nonzero "licence accepted but no --yes and no terminal"
	assert_has "no terminal to confirm on" "asks for --yes"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "non-interactive install"
	assert_grep "$T/opt/license-accepted" "version=2.0" "licence version recorded"
	assert_grep "$T/opt/license-accepted" "accepted_at=" "acceptance time recorded"
	assert_grep "$T/opt/license-accepted" "sha256=" "licence text hash recorded"
	assert_file "$T/opt/LICENSE" "licence text installed next to it"
	assert_has "Licence version 2.0 accepted with --accept-license" "acceptance shown"
}

t_licence_interactive() {
	# Decline.
	run_tty "n|n" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes
	assert_nonzero "licence declined"
	assert_has "licence was not accepted" "declining stops the install"
	assert_no_file "$T/opt/.env" "nothing installed after declining"
	# --yes does not accept the licence, it still asks.
	assert_has "Do you accept the licence?" "asked despite --yes"
	# Accept, with validation of the domain and email on the way.
	# The apps question comes after the email: no keeps the control plane alone, as these tests always checked.
	run_tty "n|y|not a domain|app.example.com|nope|me@example.com|n|y" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt"
	assert_rc 0 "interactive install"
	assert_has "Expected: a DNS name such as app.example.com" "domain validated"
	assert_has "Expected: an email address such as you@example.com" "email validated"
	assert_grep "$T/opt/.env" "WCWS_DOMAIN=app.example.com" "domain stored"
	assert_grep "$T/opt/license-accepted" "version=2.0" "licence recorded"
	# A second run does not ask again.
	run_tty "n|y" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt"
	assert_rc 0 "re-run asks only for the plan"
	assert_has "was accepted on" "earlier acceptance recognised"
}

t_licence_changed_gates_upgrade() {
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "first install"
	# Simulate an installation that accepted only the previous proprietary terms.
	printf 'version=1.0\n' >"$T/opt/license-accepted"
	build_control 1.2.4 amd64
	local pkg
	pkg="$(PKG 1.2.4)"
	run env WCWS_INSTALL_DIR="$T/opt" bash "$pkg/upgrade.sh"
	assert_nonzero "upgrade with a changed licence and no terminal"
	assert_has "the licence changed (version 2.0)" "upgrade stops"
	assert_grep "$T/opt/.env" "WCWS_VERSION=1.2.3" "still on the old version"
	run env WCWS_INSTALL_DIR="$T/opt" bash "$pkg/upgrade.sh" --accept-license
	assert_rc 0 "upgrade with --accept-license"
	assert_grep "$T/opt/license-accepted" "version=2.0" "new licence version recorded"
	assert_grep "$T/opt/.env" "WCWS_VERSION=1.2.4" "upgraded"
	assert_file "$T/usrbin/berth" "berth link refreshed"
	# The installer on the old version would ask again: installing the newer release over it records the new text.
}

t_noninteractive_install() {
	installer 1.2.3 amd64 "--dir" "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install"
	assert_file "$T/opt/.env" ".env created"
	assert_grep "$T/opt/.env" "WCWS_DOMAIN=app.example.com" "domain"
	assert_grep "$T/opt/.env" "WCWS_ACME_EMAIL=me@example.com" "email"
	assert_grep "$T/opt/.env" "WCWS_VERSION=1.2.3" "version"
	if [ "$(grep -c '^WCWS_DB_PASSWORD=[0-9a-f]\{48\}$' "$T/opt/.env")" = 1 ]; then pass; else fail "database password is 48 hex characters"; fi
	local mode
	mode="$(find "$T/opt/.env" -maxdepth 0 -perm 600 -print)"
	if [ -n "$mode" ]; then pass; else fail ".env mode is not 600"; fi
	assert_grep "$T/calls.log" "docker load --input" "images loaded"
	assert_grep "$T/calls.log" "up --detach --remove-orphans" "stack started"
	assert_file "$T/opt/berth.sh" "helper installed"
	assert_file "$T/usrbin/berth" "berth symlink"
	assert_file "$T/units/wcws-updater.path" "updater unit written"
	assert_grep "$T/calls.log" "systemctl enable --now wcws-updater.path" "updater enabled"
	assert_file "$T/usrbin/wcws-updater" "updater command"
	if [ -n "$(ls "$T"/opt/logs/install-*.log 2>/dev/null)" ]; then pass; else fail "log file under the install dir"; fi
	assert_has "https://app.example.com/setup?token=abc123" "setup link shown"
	assert_has "berth status | update | backup | logs | uninstall" "commands listed"
	assert_has "sudo berth backup" "next steps"
	assert_has "$T/opt/backups" "backup location"
	assert_has "wcws-control_pgdata" "data location"
	# Every command's output is in the log.
	if grep -q "docker load" "$T"/opt/logs/install-*.log; then pass; else fail "log records the commands"; fi
	# Flags and env both work.
	rm -rf "$T/opt"
	: >"$T/calls.log"
	rm -f "$T"/units/*
	run env WCWS_DOMAIN=env.example.com WCWS_ACME_EMAIL=env@example.com bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --yes --accept-license --no-updater --skip-dns
	assert_rc 0 "env variables as input"
	assert_grep "$T/opt/.env" "WCWS_DOMAIN=env.example.com" "domain from env"
	assert_no_file "$T/units/wcws-updater.path" "--no-updater respected"
	assert_has "skipped with --skip-dns" "dns check skipped"
	# Custom ports are validated and stored.
	rm -rf "$T/opt"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license --http-port 8080 --https-port 8443 --gateway-port 9443
	assert_rc 0 "custom ports"
	assert_grep "$T/opt/.env" "WCWS_HTTP_PORT=8080" "http port stored"
	assert_grep "$T/opt/.env" "WCWS_GATEWAY_PORT=9443" "gateway port stored"
	installer 1.2.3 amd64 --dir "$T/opt2" --domain app.example.com --email me@example.com --yes --accept-license --http-port 99999
	assert_nonzero "invalid port"
	assert_has "'99999' is not a valid port" "port validated"
	installer 1.2.3 amd64 --dir "$T/opt2" --domain 'not a domain' --email me@example.com --yes --accept-license
	assert_nonzero "invalid domain"
	assert_has "is not a valid public DNS name" "domain validated"
	installer 1.2.3 amd64 --dir "$T/opt2" --domain app.example.com --email nope --yes --accept-license
	assert_nonzero "invalid email"
	assert_has "is not a valid email address" "email validated"
	installer 1.2.3 amd64 --dir "$T/opt2" --yes --accept-license
	assert_nonzero "no domain and no terminal"
	assert_has "Run again with --domain" "tells which flag"
}

t_preflight_failures() {
	STUB_LISTEN="80 4443" installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "busy ports"
	assert_has "Port 80" "port 80 reported"
	assert_has "already in use (HTTP (certificates))" "port 80 busy"
	assert_has "Port 4443" "port 4443 reported"
	assert_has "check(s) failed, nothing was changed" "stops before changing anything"
	assert_no_file "$T/opt" "no install directory"
	assert_no_grep "$T/calls.log" "docker load" "no docker load"
	printf 'MemTotal:         400000 kB\n' >"$T/meminfo"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "too little memory"
	assert_has "At least 1 GB is required" "memory hint"
	printf 'MemTotal:        4000000 kB\n' >"$T/meminfo"
	STUB_UID=1000 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "not root"
	assert_has "Run it with sudo" "sudo hint"
	STUB_DOCKER_DOWN=1 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "docker daemon down"
	assert_has "the daemon is not running" "daemon hint"
	assert_has "systemctl enable --now docker" "daemon fix"
	# Not Linux.
	write_stub uname 'case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac'
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "not Linux"
	assert_has "installs on Linux servers only" "OS hint"
	make_stubs
	# DNS: warns but does not stop.
	STUB_DNS_IP=198.51.100.7 STUB_PUBLIC_IP=203.0.113.99 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "dns mismatch is a warning"
	assert_has "app.example.com -> 198.51.100.7, but this server is 203.0.113.99" "dns mismatch explained"
	assert_has "turn it off until the certificate is issued" "proxy hint"
	rm -rf "$T/opt"
	STUB_DNS_IP="" installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "unresolved domain is a warning"
	assert_has "does not resolve yet" "unresolved explained"
}

t_idempotent_rerun() {
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "first install"
	local pw
	pw="$(grep '^WCWS_DB_PASSWORD=' "$T/opt/.env")"
	printf 'WCWS_LOG_LEVEL=debug\n' >>"$T/opt/.env"
	cp "$T/opt/.env" "$T/env.before"
	# Re-run with the same version: no flags needed besides --yes (licence already accepted, domain and email remembered).
	STUB_LISTEN="80 443 4443" installer 1.2.3 amd64 --dir "$T/opt" --yes
	assert_rc 0 "re-run"
	assert_has "Kept your existing" ".env kept"
	assert_has "in use by this Berth installation" "its own ports are not a conflict"
	assert_grep "$T/opt/.env" "$pw" "database password unchanged"
	assert_grep "$T/opt/.env" "WCWS_LOG_LEVEL=debug" "custom setting kept"
	assert_grep "$T/opt/.env" "WCWS_DOMAIN=app.example.com" "domain kept"
	assert_has "Repair or refresh the existing Berth 1.2.3 installation" "reported as a repair"
	# Upgrade by re-running a newer release's installer: backup first, .env kept, new version written.
	build_control 1.2.4 amd64
	cp "$T/opt/backup-db.sh" "$T/backup.keep" 2>/dev/null || true
	: >"$T/calls.log"
	run env bash "$(PKG 1.2.4)/install.sh" --dir "$T/opt" --yes
	assert_rc 0 "upgrade"
	assert_has "Upgrade Berth 1.2.3 -> 1.2.4" "upgrade announced"
	assert_grep "$T/opt/backup.log" "backup ran" "database backed up first"
	assert_grep "$T/opt/.env" "$pw" "password unchanged after upgrade"
	assert_grep "$T/opt/.env" "WCWS_VERSION=1.2.4" "version updated"
	assert_grep "$T/opt/VERSION" "1.2.4" "files updated"
}

t_output_plain_and_color() {
	# Not a terminal: no escape codes, ASCII only.
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install"
	assert_plain "output when not a terminal"
	rm -rf "$T/opt"
	NO_COLOR=1 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_plain "output with NO_COLOR"
	rm -rf "$T/opt"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license --plain
	assert_plain "output with --plain"
	# On a terminal: colour and Unicode (with a UTF-8 locale), the box and the spinner done marks.
	rm -rf "$T/opt"
	run_tty "" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install on a terminal"
	if printf '%s' "$OUT" | grep -q "$(printf '\033')\[3[0-9]m"; then pass; else fail "colour on a terminal"; fi
	assert_has "╭" "unicode box on a terminal"
	assert_has "✔" "check marks"
	cp "$LAST_TRANSCRIPT" "$T/transcripts/interactive-colour.txt"
	# Terminal but NO_COLOR: no escape codes.
	rm -rf "$T/opt"
	NO_COLOR=1 run_tty "" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install on a terminal with NO_COLOR"
	if printf '%s' "$OUT" | LC_ALL=C grep -q "$(printf '\033')"; then fail "NO_COLOR on a terminal leaks escape codes"; else pass; fi
	# Terminal with --plain: ASCII.
	rm -rf "$T/opt"
	run_tty "" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license --plain
	assert_rc 0 "install on a terminal with --plain"
	assert_plain "plain mode on a terminal"
	cp "$LAST_TRANSCRIPT" "$T/transcripts/interactive-plain.txt"
	# Terminal with a non-UTF-8 locale: colour but ASCII glyphs.
	rm -rf "$T/opt"
	: >"$T/calls.log"
}

t_gum_prompts() {
	cat >"$BIN/gum" <<'EOF'
#!/bin/sh
echo "gum $*" >>"$STUB_LOG"
case "$1" in
confirm) exit 0 ;;
input)
	case "$*" in
	*"DNS name"*) echo app.example.com ;;
	*"Let's Encrypt"*) echo me@example.com ;;
	*) echo ;;
	esac ;;
esac
EOF
	chmod +x "$BIN/gum"
	run_tty "" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --no-apps
	rm -f "$BIN/gum"
	assert_rc 0 "install through gum"
	assert_grep "$T/calls.log" "gum input" "gum drew the text prompts"
	assert_grep "$T/calls.log" "gum confirm" "gum drew the questions"
	assert_grep "$T/opt/.env" "WCWS_DOMAIN=app.example.com" "answers from gum used"
	assert_grep "$T/opt/license-accepted" "version=2.0" "licence accepted through gum"
}

t_docker_install() {
	# Docker missing, apt has the compose plugin: installed after the plan is confirmed.
	rm -f "$BIN/docker"
	STUB_APT_CANDIDATE=2.29.1 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install with docker installation"
	assert_has "Will install Docker with apt" "plan mentions it"
	assert_grep "$T/calls.log" "apt-get install -y docker.io docker-compose-v2" "installed from the distro packages"
	assert_grep "$T/calls.log" "systemctl enable --now docker" "docker service enabled"
	assert_grep "$T/calls.log" "docker load" "install continued"
	assert_no_grep "$T/calls.log" "curl " "no remote script downloaded"
	# No compose package available (Debian 12): manual instructions, nothing else done.
	rm -rf "$T/opt"
	rm -f "$BIN/docker"
	: >"$T/calls.log"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "no packages"
	assert_has "https://docs.docker.com/engine/install/" "manual instructions"
	assert_has "docker compose version" "verification command"
	assert_no_grep "$T/calls.log" "docker load" "nothing installed"
	# Unsupported distribution: a failed preflight with the instructions.
	printf 'ID=arch\nPRETTY_NAME="Arch Linux"\n' >"$T/os-release"
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_nonzero "unsupported distro"
	assert_has "Install it from https://docs.docker.com/engine/install/" "manual hint"
	# Docker present but no compose plugin.
	printf 'ID=ubuntu\nPRETTY_NAME="Ubuntu"\n' >"$T/os-release"
	cp "$T/docker.src" "$BIN/docker"
	STUB_NO_COMPOSE=1 STUB_APT_CANDIDATE=2.29.1 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_has "without the Compose plugin" "missing compose reported"
}

t_firewall() {
	STUB_UFW=active installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install with ufw active"
	assert_has "ufw is active and does not allow port(s) 80 443 4443" "firewall noticed"
	assert_grep "$T/calls.log" "ufw allow 80/tcp" "port 80 opened"
	assert_grep "$T/calls.log" "ufw allow 443/tcp" "port 443 opened"
	assert_grep "$T/calls.log" "ufw allow 4443/tcp" "port 4443 opened"
	rm -rf "$T/opt"
	: >"$T/calls.log"
	STUB_UFW=inactive installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_no_grep "$T/calls.log" "ufw allow" "inactive ufw left alone"
	rm -rf "$T/opt"
	: >"$T/calls.log"
	STUB_UFW=active STUB_UFW_RULES="80/tcp                     ALLOW       Anywhere
443/tcp                    ALLOW       Anywhere" installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install with some ports already allowed"
	assert_grep "$T/calls.log" "ufw allow 4443/tcp" "only the missing port opened"
	assert_no_grep "$T/calls.log" "ufw allow 80/tcp" "allowed port not touched"
	rm -rf "$T/opt"
	: >"$T/calls.log"
	STUB_FIREWALLD=1 installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_grep "$T/calls.log" "firewall-cmd --permanent --add-port=443/tcp" "firewalld port opened"
	assert_grep "$T/calls.log" "firewall-cmd --reload" "firewalld reloaded"
	# Without --yes on a terminal the question is asked and a "no" leaves the firewall alone.
	rm -rf "$T/opt"
	: >"$T/calls.log"
	STUB_UFW=active run_tty "n|y|n" bash "$(PKG 1.2.3)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --accept-license
	assert_rc 0 "declining the firewall question"
	assert_no_grep "$T/calls.log" "ufw allow" "declined firewall change not made"
}

t_helper_and_uninstall() {
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "install"
	run "$T/usrbin/berth" help
	assert_rc 0 "berth help"
	assert_has "berth status" "help lists status"
	assert_has "berth uninstall" "help lists uninstall"
	run "$T/usrbin/berth" version
	assert_has "Berth 1.2.3" "version"
	run "$T/usrbin/berth" frobnicate
	assert_nonzero "unknown command"
	run "$T/usrbin/berth" status
	assert_rc 0 "berth status"
	assert_has "healthy" "status shows health"
	run "$T/usrbin/berth" logs control-plane
	assert_rc 0 "berth logs"
	assert_grep "$T/calls.log" "logs --no-color --tail 200 control-plane" "logs passes the service"
	run "$T/usrbin/berth" setup-link
	assert_has "https://app.example.com/setup?token=abc123" "setup link"
	# update: wrapped around the updater, --accept-license becomes the environment switch.
	printf '#!/bin/sh\necho "updater $* accept=$BERTH_ACCEPT_LICENSE"\n' >"$T/opt/wcws-updater.sh"
	chmod +x "$T/opt/wcws-updater.sh"
	run "$T/usrbin/berth" update --accept-license --yes
	assert_has "updater apply --yes accept=1" "update passes options and the licence switch"
	run "$T/usrbin/berth" update check
	assert_has "updater check" "update check"
	# uninstall keeps the data.
	run "$T/usrbin/berth" uninstall --yes
	assert_rc 0 "uninstall"
	assert_grep "$T/calls.log" "down --remove-orphans" "stack removed"
	assert_no_grep "$T/calls.log" "--volumes" "volumes kept"
	assert_file "$T/opt/.env" "install dir kept"
	assert_no_file "$T/usrbin/berth" "berth command removed"
	assert_no_file "$T/units/wcws-updater.path" "updater units removed"
	# purge deletes everything.
	installer 1.2.3 amd64 --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	run bash "$T/opt/uninstall.sh" --purge
	assert_nonzero "purge without a terminal or --yes"
	assert_has "No terminal to confirm on" "purge needs confirmation"
	run bash "$T/opt/uninstall.sh" --purge --yes
	assert_rc 0 "purge"
	assert_grep "$T/calls.log" "--volumes" "volumes removed"
	assert_no_file "$T/opt" "install dir removed"
}

t_agent_installer() {
	publish amd64 1.2.3
	render "$T/rendered"
	local agent_dir="$PKGS/amd64/berth-agent-1.2.3-linux-amd64" args
	args=(--prefix "$T/agent/opt" --data-dir "$T/agentdata" --user "$(id -un)")
	export STUB_GOOD_TOKEN=good-token-0123456789 STUB_DATA="$T/agentdata"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" bash "$agent_dir/install-agent.sh" "${args[@]}" --yes
	assert_nonzero "agent without licence flag"
	assert_has "The licence must be accepted" "agent licence required"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license
	assert_nonzero "agent without a token"
	assert_has "Set BERTH_JOIN_TOKEN" "token variable named"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=bad bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license
	assert_nonzero "short token"
	assert_has "does not look like a join token" "token validated"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=wrong-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license
	assert_nonzero "rejected token"
	assert_has "Enrollment failed" "enrollment failure explained"
	assert_has "single use" "token hint"
	assert_lacks "wrong-token-0123456789" "the token is never printed"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license --runtime kubernetes
	assert_nonzero "kubernetes without kubeconfig"
	assert_has "--runtime kubernetes needs --kubeconfig PATH" "kubeconfig required"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license --runtime nomad
	assert_nonzero "bad runtime"
	assert_has "--runtime must be docker or kubernetes" "runtime validated"
	STUB_ARCH=aarch64 run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license
	assert_nonzero "agent arch mismatch"
	assert_has "this server is arm64, this package is built for amd64" "arch mismatch"
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --yes --accept-license
	assert_rc 0 "agent install"
	assert_has "Join token received" "token accepted"
	assert_lacks "good-token-0123456789" "the token is never printed"
	assert_file "$T/agentdata/agent/agent.json" "enrolled"
	assert_grep "$T/agent/opt/license-accepted" "version=2.0" "licence recorded"
	assert_file "$T/agent/opt/LICENSE" "licence shipped"
	assert_grep "$T/calls.log" "systemctl enable wcws-agent.service" "service enabled"
	assert_no_grep "$T/agent/opt/logs/"* "good-token-0123456789" "token not in the log" 2>/dev/null
	# Re-run keeps the enrollment and needs no token.
	run env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" bash "$agent_dir/install-agent.sh" "${args[@]}" --yes
	assert_rc 0 "agent re-run"
	assert_has "Already enrolled" "enrollment kept"
	# The token on a terminal is hidden.
	rm -rf "$T/agentdata" "$T/agent"
	run_tty "n|y|good-token-0123456789|y" env STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" bash "$agent_dir/install-agent.sh" "${args[@]}" --runtime docker
	assert_rc 0 "agent install with a hidden token prompt"
	assert_lacks "good-token-0123456789" "typed token not echoed"
	cp "$LAST_TRANSCRIPT" "$T/transcripts/agent-interactive.txt"
	# The bootstrap hands everything to it.
	rm -rf "$T/agentdata" "$T/agent"
	run env BERTH_JOIN_TOKEN=good-token-0123456789 STUB_GOOD_TOKEN="$STUB_GOOD_TOKEN" STUB_DATA="$STUB_DATA" sh "$T/rendered/agent" "${args[@]}" --yes --accept-license
	assert_rc 0 "agent through the bootstrap"
	assert_has "Release signature verified" "agent bootstrap verified the manifest"
	assert_grep "$T/calls.log" "curl https://releases.example.test/berth/release.json" "agent manifest fetched"
	unset STUB_GOOD_TOKEN STUB_DATA
}

t_release_contents() {
	local v="$T/rc" tmp
	rm -rf "$v"
	mkdir -p "$v"
	# Good packages built by the fixtures.
	publish amd64 1.2.3
	run scripts/verify-release-contents.sh control "$SITE/berth-control-1.2.3-linux-amd64.tar.gz"
	assert_rc 0 "good control package"
	run scripts/verify-release-contents.sh agent "$SITE/berth-agent-1.2.3-linux-amd64.tar.gz"
	assert_rc 0 "good agent package"
	# Each forbidden thing, added to an otherwise good agent package, fails it.
	local bad
	for bad in "app/src/index.ts" "app/main.mjs.map" ".env" ".git/config" "app/server.key" "app/test/a.test.js" "docs/internal.md" "scripts/build.mjs" "app/node_modules/pkg/index.js.map"; do
		tmp="$v/x"
		rm -rf "$tmp"
		cp -R "$PKGS/amd64/berth-agent-1.2.3-linux-amd64" "$tmp"
		mkdir -p "$tmp/$(dirname "$bad")"
		printf 'x\n' >"$tmp/$bad"
		(cd "$v" && rm -rf berth-agent-1.2.3-linux-amd64 && mv x berth-agent-1.2.3-linux-amd64 && tar -czf bad-agent.tar.gz berth-agent-1.2.3-linux-amd64)
		run scripts/verify-release-contents.sh agent "$v/bad-agent.tar.gz"
		assert_nonzero "agent package with $bad"
	done
	# A declaration file in node_modules is fine; a private key in the text is not.
	tmp="$v/y"
	rm -rf "$tmp"
	cp -R "$PKGS/amd64/berth-agent-1.2.3-linux-amd64" "$tmp"
	mkdir -p "$tmp/app/node_modules/pkg"
	printf 'export {};\n' >"$tmp/app/node_modules/pkg/index.d.ts"
	(cd "$v" && rm -rf berth-agent-1.2.3-linux-amd64 && mv y berth-agent-1.2.3-linux-amd64 && tar -czf d-agent.tar.gz berth-agent-1.2.3-linux-amd64)
	run scripts/verify-release-contents.sh agent "$v/d-agent.tar.gz"
	assert_rc 0 ".d.ts accepted"
	openssl genpkey -algorithm ED25519 >"$v/berth-agent-1.2.3-linux-amd64/README.md"
	(cd "$v" && tar -czf k-agent.tar.gz berth-agent-1.2.3-linux-amd64)
	run scripts/verify-release-contents.sh agent "$v/k-agent.tar.gz"
	assert_nonzero "private key inside a file"
	assert_has "contains a private key" "key content named"
	# Documentation that only names the header (no key body) is not a leaked key.
	printf 'A PEM file starts with -----BEGIN PRIVATE KEY----- on its first line.\n' >"$v/berth-agent-1.2.3-linux-amd64/README.md"
	(cd "$v" && tar -czf doc-agent.tar.gz berth-agent-1.2.3-linux-amd64)
	run scripts/verify-release-contents.sh agent "$v/doc-agent.tar.gz"
	assert_rc 0 "a header named in documentation is accepted"
	# A control package with a stray file or a missing licence.
	cp -R "$PKGS/amd64/berth-control-1.2.3" "$v/berth-control-1.2.3"
	printf 'x\n' >"$v/berth-control-1.2.3/notes.txt"
	(cd "$v" && tar -czf bad-control.tar.gz berth-control-1.2.3)
	run scripts/verify-release-contents.sh control "$v/bad-control.tar.gz"
	assert_nonzero "stray file in the control package"
	rm -f "$v/berth-control-1.2.3/notes.txt" "$v/berth-control-1.2.3/LICENSE"
	(cd "$v" && tar -czf nolicence.tar.gz berth-control-1.2.3)
	run scripts/verify-release-contents.sh control "$v/nolicence.tar.gz"
	assert_nonzero "control package without LICENSE"
	assert_has "LICENSE is missing from the package" "missing licence named"
	# Image archives: a docker save layout with one layer.
	local img="$v/img"
	fresh_layer() { # the files a good control plane image has under /app, plus a base layer certificate
		rm -rf "$img/layer1"
		mkdir -p "$img/layer1/app/node_modules/dep" "$img/layer1/app/apps/api/dist" "$img/layer1/app/apps/cli/dist" "$img/layer1/app/apps/web/dist" \
			"$img/layer1/app/packages/db/drizzle/meta" "$img/layer1/etc/ssl/certs"
		printf 'bundle\n' >"$img/layer1/app/apps/api/dist/main.mjs"
		printf 'bundle\n' >"$img/layer1/app/apps/cli/dist/main.mjs"
		printf '<html></html>\n' >"$img/layer1/app/apps/web/dist/index.html"
		printf 'select 1;\n' >"$img/layer1/app/packages/db/drizzle/0000_init.sql"
		printf '{}\n' >"$img/layer1/app/packages/db/drizzle/meta/_journal.json"
		printf 'module.exports = 1\n' >"$img/layer1/app/node_modules/dep/index.js"
		printf 'export {}\n' >"$img/layer1/app/node_modules/dep/index.d.ts"
		printf 'x\n' >"$img/layer1/app/LICENSE"
		printf 'x\n' >"$img/layer1/app/NOTICE"
		printf 'x\n' >"$img/layer1/app/THIRD_PARTY_NOTICES.md"
		printf 'pub\n' >"$img/layer1/app/release-public-key.pem"
		printf 'cert\n' >"$img/layer1/etc/ssl/certs/ca.pem"
	}
	make_image() { # make_image <out>: tar the layer dir into a docker save layout
		local out="$1"
		rm -rf "$img/save"
		mkdir -p "$img/save/blobs"
		tar -cf "$img/save/blobs/layer1.tar" -C "$img/layer1" .
		printf '[{"Config":"c.json","RepoTags":["wcws/control-plane:1.2.3"],"Layers":["blobs/layer1.tar"]},{"Config":"d.json","RepoTags":["wcws-local/postgres:17-alpine"],"Layers":[]}]\n' >"$img/save/manifest.json"
		tar -cf "$out" -C "$img/save" .
	}
	fresh_layer
	make_image "$v/good-images.tar"
	run scripts/verify-release-contents.sh image "$v/good-images.tar"
	assert_rc 0 "good image (a .pem under /etc is the base layer's)"
	for bad in "app/apps/api/dist/main.mjs.map" "app/src/x.ts" "app/.env" "app/.git/HEAD" "app/node_modules/dep/index.js.map" "app/extra.js" "app/apps/api/test/a.test.ts" "root/.ssh/id_rsa"; do
		fresh_layer
		mkdir -p "$img/layer1/$(dirname "$bad")"
		printf 'x\n' >"$img/layer1/$bad"
		make_image "$v/bad-images.tar"
		run scripts/verify-release-contents.sh image "$v/bad-images.tar"
		assert_nonzero "image with $bad"
	done
	fresh_layer
	printf '//# sourceMappingURL=main.mjs.map\n' >>"$img/layer1/app/apps/api/dist/main.mjs"
	make_image "$v/map-ref.tar"
	run scripts/verify-release-contents.sh image "$v/map-ref.tar"
	assert_nonzero "bundle that points at a source map"
	assert_has "refers to a source map" "source map reference named"
}

t_selftest_vector_in_sync() {
	local a b
	a="$(grep '^MCowBQ' deploy/release/verify.sh)"
	b="$(grep '^MCowBQ' scripts/installer/bootstrap-lib.sh)"
	if [ -n "$a" ] && [ "$a" = "$b" ]; then pass; else fail "the Ed25519 self test key differs between verify.sh and bootstrap-lib.sh"; fi
	a="$(grep "^SELFTEST_SIG=" deploy/release/verify.sh)"
	b="$(grep "^SELFTEST_SIG=" scripts/installer/bootstrap-lib.sh)"
	if [ -n "$a" ] && [ "$a" = "$b" ]; then pass; else fail "the Ed25519 self test signature differs"; fi
}

t_render() {
	BERTH_RELEASE_BASE_URL=http://insecure.example.test scripts/installer/render.sh "$T/bad" >/dev/null 2>&1
	RC=$?
	OUT=""
	assert_nonzero "http base url refused"
	BERTH_GET_URL='https://x.test/$(rm)' BERTH_RELEASE_BASE_URL=https://a.test scripts/installer/render.sh "$T/bad" >/dev/null 2>&1
	RC=$?
	assert_nonzero "shell metacharacters refused"
	render "$T/r2"
	assert_grep "$T/r2/install" 'BASE_URL="https://releases.example.test/berth"' "base url filled in"
	assert_grep "$T/r2/install" "BEGIN PUBLIC KEY" "public key filled in"
	assert_no_grep "$T/r2/install" "@BERTH_" "no placeholder left"
	assert_no_grep "$T/r2/agent" "@BOOTSTRAP_LIB@" "library inlined"
	if sh -n "$T/r2/install" && sh -n "$T/r2/agent"; then pass; else fail "rendered scripts are valid sh"; fi
	if command -v dash >/dev/null 2>&1; then
		if dash -n "$T/r2/install" && dash -n "$T/r2/agent"; then pass; else fail "dash accepts the rendered scripts"; fi
	fi
}

# ------------------------------------------------------------------------------------------------ single-server mode

# apps_release: a 1.3.0 release whose control package carries a stub updater: `fetch-agent` unpacks the agent package from
# the test site (the real command is tested in apps/api/test/updater-scripts.test.ts, against a signed manifest).
apps_release() {
	[ ! -f "$T/apps-release.done" ] || return 0
	publish amd64 1.3.0
	local d="$PKGS/amd64/berth-control-1.3.0"
	cat >"$d/wcws-updater.sh" <<'EOF'
#!/bin/sh
echo "updater $*" >>"$STUB_LOG"
case "$1" in
fetch-agent) mkdir -p "$2" && tar -xzf "$STUB_SITE/berth-agent-$(tr -d '[:space:]' <"$(dirname "$0")/VERSION")-linux-amd64.tar.gz" -C "$2" ;;
esac
exit 0
EOF
	chmod +x "$d/wcws-updater.sh"
	write_sums "$d"
	: >"$T/apps-release.done"
}

# apps_run <cmd...>: run with the places the local agent writes to redirected into the temp directory.
apps_run() {
	run env WCWS_AGENT_DATA_DIR="$T/agentdata" BERTH_AGENT_PREFIX="$T/agent/opt" STUB_DATA="$T/agentdata" \
		STUB_GOOD_TOKEN=good-token-0123456789 BERTH_NODE_NAME=test-node "$@"
}
apps_install() { apps_run bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license "$@"; }
apps_berth() { apps_run bash "$T/opt/berth.sh" "$@"; }
apps_prepare() {
	apps_release
	rm -rf "$T/agentdata" "$T/agent"
}
# last_up: the last `compose up` the stub docker saw.
last_up() { grep 'compose .* up --detach' "$T/calls.log" | tail -n 1; }
# assert_env <file> <KEY=value> <desc>: the active (not commented) line is there. assert_no_env <file> <KEY> <desc>: no active line.
assert_env() { if grep -q "^$2\$" "$1" 2>/dev/null; then pass; else fail "$3: $1 has no active line $2"; fi; }
assert_no_env() { if grep -q "^$2=" "$1" 2>/dev/null; then fail "$3: $1 sets $2"; else pass; fi; }

t_apps_install() {
	apps_prepare
	STUB_UFW=active apps_install --with-apps
	assert_rc 0 "install with apps"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "the setting is written by the installer"
	assert_env "$T/opt/.env" "WCWS_LOCAL_NODE_NAME=test-node" "node name stored"
	assert_grep "$T/opt/.env" "WCWS_AGENT_DATA_DIR=$T/agentdata" "agent data dir stored"
	assert_file "$T/opt/compose.single-server.yaml" "override installed"
	assert_file "$T/opt/traefik/dynamic.single-server.yml" "route file installed"
	# The control plane's route file sits next to the apps' route files, and the proxy user's log directory exists.
	assert_file "$T/agentdata/traefik/dynamic/berth-control.yml" "control route file placed in the shared directory"
	if cmp -s "$T/agentdata/traefik/dynamic/berth-control.yml" deploy/traefik/dynamic.single-server.yml; then pass; else fail "the placed route file is the release's"; fi
	assert_no_file "$T/agentdata/traefik/dynamic/.berth-control.yml.new" "no temporary file left"
	assert_file "$T/agentdata/edge-access/access.log" "access log file prepared"
	if [ -n "$(find "$T/agentdata/edge-access" -maxdepth 0 -perm -2000 -print)" ] || [ "$(uname -s)" != Linux ]; then pass; else fail "access log directory is setgid"; fi
	# The override was in the very first compose command that started the stack, so Traefik was never started twice.
	if [ "$(grep -c 'compose .* up --detach' "$T/calls.log")" = 1 ]; then pass; else fail "the stack is started once"; fi
	if last_up | grep -q -- "-f $T/opt/compose.single-server.yaml"; then pass; else fail "the override is merged into the start command"; fi
	# The node: a single-use token from the control plane, installed in external edge mode, with no token in any output.
	if [ "$(grep -c 'wcws enroll-local --name test-node' "$T/calls.log")" = 1 ]; then pass; else fail "one enrollment token was requested"; fi
	assert_grep "$T/calls.log" "updater fetch-agent" "agent package fetched through the updater"
	assert_file "$T/agentdata/agent/agent.json" "agent enrolled"
	assert_grep "$T/units/wcws-agent.service" "Environment=WCWS_EDGE_EXTERNAL_CONTAINER=wcws-control-traefik" "agent uses the control plane's proxy"
	assert_no_grep "$T/units/wcws-agent.service" "WCWS_EDGE_BIND" "no second proxy is published"
	assert_grep "$T/calls.log" "ufw allow from 172.16.0.0/12 to any port 18099" "waker firewall rule added"
	assert_grep "$T/calls.log" "$T/agentdata --enable-build" "the local node can build from git"
	assert_lacks "good-token-0123456789" "the token is never printed"
	if grep -rq "good-token-0123456789" "$T"/opt/logs "$T/agent/opt/logs" 2>/dev/null; then fail "the token is in a log"; else pass; fi
	assert_has "Apps on this server: yes, as the node test-node" "choice shown"
	assert_has "your apps run on this server (the node test-node)" "ready to deploy right away"
	assert_has "berth status | update | backup | logs | apps | uninstall" "commands include apps"
}

t_apps_no_apps_parity() {
	apps_prepare
	local norm='s/install-[0-9TZ]*\.log/install-X.log/; s/ ([0-9]*s)//'
	apps_install
	assert_rc 0 "install without a flag and without a terminal"
	local plain="$OUT"
	assert_grep "$T/calls.log" "up --detach --remove-orphans" "stack started"
	assert_no_grep "$T/calls.log" "compose.single-server.yaml" "the override is not used"
	assert_no_env "$T/opt/.env" "WCWS_SINGLE_SERVER" "no apps setting written"
	assert_no_env "$T/opt/.env" "WCWS_LOCAL_NODE_NAME" "no node name written"
	grep -v '^WCWS_DB_PASSWORD=' "$T/opt/.env" >"$T/env.plain"
	assert_no_file "$T/agentdata" "no agent directories"
	assert_no_file "$T/agent" "no agent installed"
	rm -rf "$T/opt" "$T/units"/* "$T/usrbin"/*
	: >"$T/calls.log"
	apps_install --no-apps
	assert_rc 0 "install with --no-apps"
	grep -v '^WCWS_DB_PASSWORD=' "$T/opt/.env" >"$T/env.noapps"
	if cmp -s "$T/env.plain" "$T/env.noapps"; then pass; else fail "--no-apps writes the same .env as no flag"; fi
	if [ "$(printf '%s' "$plain" | sed "$norm")" = "$(printf '%s' "$OUT" | sed "$norm")" ]; then pass; else
		fail "--no-apps prints exactly what the install without a flag prints"
		diff <(printf '%s\n' "$plain" | sed "$norm") <(printf '%s\n' "$OUT" | sed "$norm") | head -n 10
	fi
	assert_lacks "single-server" "no mention of single-server mode"
	assert_lacks "apps enable" "no mention of apps"
	assert_has "berth status | update | backup | logs | uninstall" "the command list is the old one"
	assert_no_grep "$T/calls.log" "compose.single-server.yaml" "the override is not used with --no-apps"
	assert_no_grep "$T/calls.log" "enroll-local" "no enrollment"
}

t_apps_refusals() {
	apps_prepare
	STUB_LISTEN="80" apps_install --with-apps
	assert_nonzero "port 80 busy"
	assert_has "Port 80" "the busy port is named"
	assert_has "already in use" "and refused"
	assert_no_file "$T/opt/.env" "nothing was installed"
	STUB_EDGE_PROXY=1 apps_install --with-apps
	assert_nonzero "an edge proxy of Berth already runs here"
	assert_has "wcws-edge-proxy" "the conflict is named"
	assert_no_file "$T/opt/.env" "nothing was installed after the refusal"
	STUB_EDGE_NETWORK=1 STUB_EDGE_NETWORK_PROJECT=other apps_install --with-apps
	assert_nonzero "a foreign wcws-edge network"
	assert_has "network named wcws-edge already exists" "the network conflict is named"
	mkdir -p "$T/units" && printf '[Unit]\n' >"$T/units/wcws-agent.service"
	apps_install --with-apps
	assert_nonzero "an agent is already installed"
	assert_has "already installed on this machine" "the agent conflict is named"
	rm -f "$T/units/wcws-agent.service"
	apps_install --with-apps --node-name "bad name"
	assert_nonzero "invalid node name"
	assert_has "not a usable node name" "node name validated"
}

t_apps_no_git() {
	apps_prepare
	rm -f "$BIN/git"
	STUB_UFW=active apps_install --with-apps
	assert_rc 0 "install with apps and no git on the machine"
	assert_grep "$T/calls.log" "apt-get install.* git" "installing git is attempted"
	assert_has "cannot build from git" "the missing git is explained"
	assert_has "sudo berth apps enable" "with the way to fix it"
	assert_no_grep "$T/calls.log" "$T/agentdata --enable-build" "no build flag without git"
}

t_apps_idempotent_rerun() {
	apps_prepare
	apps_install --with-apps
	assert_rc 0 "first install"
	cp "$T/opt/.env" "$T/env.before"
	: >"$T/calls.log"
	STUB_LISTEN="80 443 4443" STUB_ENROLLED=1 STUB_EDGE_NETWORK=1 STUB_EDGE_NETWORK_PROJECT=wcws-control apps_run bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --yes
	assert_rc 0 "re-run"
	assert_has "already installed" "the agent is kept"
	assert_no_grep "$T/calls.log" "enroll-local" "no second enrollment"
	assert_no_grep "$T/calls.log" "updater fetch-agent" "no second download"
	assert_no_grep "$T/calls.log" "enroll" "the agent was not enrolled again"
	assert_has "Apps on this server: yes" "single-server mode is kept"
	if cmp -s "$T/env.before" "$T/opt/.env"; then pass; else fail ".env is unchanged by the re-run"; fi
	if last_up | grep -q -- "-f $T/opt/compose.single-server.yaml"; then pass; else fail "the override stays on"; fi
	# A node that an earlier release enrolled without builds is switched to build-capable by the re-run.
	if jq -e '.enableBuild == true' "$T/agentdata/agent/agent.json" >/dev/null 2>&1; then pass; else fail "the re-run turns builds on for an identity that has them off"; fi
	# --no-apps cannot silently switch it off.
	apps_run bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --yes --no-apps
	assert_nonzero "--no-apps over single-server mode"
	assert_has "berth apps disable" "points at the right command"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "the setting stays"
}

t_apps_setup_pending() {
	apps_prepare
	STUB_NODE_STATE=setup apps_install --with-apps
	assert_rc 0 "control plane installed while the owner account does not exist yet"
	assert_has "berth apps enable" "tells how to finish"
	assert_no_grep "$T/calls.log" "enroll-local" "no token is requested before setup"
	assert_no_file "$T/agentdata/agent/agent.json" "no agent yet"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "single-server mode is on"
	assert_has "https://app.example.com/setup?token=abc123" "the setup link is shown"
	# Once the account exists, `berth apps enable` finishes the job and is safe to run again.
	apps_berth apps enable --yes
	assert_rc 0 "apps enable after setup"
	assert_file "$T/agentdata/agent/agent.json" "agent enrolled"
	apps_berth apps enable --yes
	assert_rc 0 "apps enable again"
	assert_has "already installed" "second run installs nothing"
	if [ "$(grep -c 'wcws enroll-local' "$T/calls.log")" = 1 ]; then pass; else fail "enrolled exactly once"; fi
}

t_apps_interactive_default() {
	apps_prepare
	run_tty "n|y|y|y" env WCWS_AGENT_DATA_DIR="$T/agentdata" BERTH_AGENT_PREFIX="$T/agent/opt" BERTH_NODE_NAME=test-node \
		bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com
	assert_rc 0 "interactive install"
	assert_has "Run your apps on this server too?" "the question is asked at a terminal"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "yes is the default answer"
	assert_file "$T/agentdata/agent/agent.json" "agent enrolled"
	rm -rf "$T/opt" "$T/agentdata" "$T/agent"
	run_tty "n|y|y" env WCWS_AGENT_DATA_DIR="$T/agentdata" BERTH_AGENT_PREFIX="$T/agent/opt" BERTH_NODE_NAME=test-node \
		bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --no-apps
	assert_rc 0 "interactive install with --no-apps"
	assert_lacks "Run your apps on this server too?" "--no-apps asks nothing"
	assert_no_env "$T/opt/.env" "WCWS_SINGLE_SERVER" "and writes nothing"
	# --yes accepts the plan, it does not choose apps: at a terminal too, nothing is asked and nothing changes.
	rm -rf "$T/opt" "$T/agentdata" "$T/agent"
	run_tty "" env WCWS_AGENT_DATA_DIR="$T/agentdata" BERTH_AGENT_PREFIX="$T/agent/opt" BERTH_NODE_NAME=test-node \
		bash "$(PKG 1.3.0)/install.sh" --dir "$T/opt" --domain app.example.com --email me@example.com --yes --accept-license
	assert_rc 0 "interactive install with --yes"
	assert_lacks "Run your apps on this server too?" "--yes does not ask"
	assert_no_env "$T/opt/.env" "WCWS_SINGLE_SERVER" "--yes does not turn apps on"
	assert_no_file "$T/agent" "no agent installed"
}

t_apps_berth_commands() {
	apps_prepare
	apps_install --no-apps
	assert_rc 0 "two-server install"
	apps_berth apps status
	assert_rc 0 "status when off"
	assert_has "off: this server runs the control plane only" "status says off"
	apps_berth apps disable --yes
	assert_nonzero "disable when it is not on"
	assert_has "Single-server mode is not on" "disable says so"
	STUB_EDGE_PROXY=1 apps_berth apps enable --yes
	assert_nonzero "enable refused next to an app server's proxy"
	assert_has "wcws-edge-proxy" "reason named"
	assert_no_env "$T/opt/.env" "WCWS_SINGLE_SERVER" "nothing switched on"
	: >"$T/calls.log"
	apps_berth apps enable --yes
	assert_rc 0 "apps enable"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "setting written"
	assert_env "$T/opt/.env" "WCWS_LOCAL_NODE_NAME=test-node" "node name written"
	assert_file "$T/agentdata/traefik/dynamic/berth-control.yml" "control route file placed"
	if last_up | grep -q -- "-f $T/opt/compose.single-server.yaml"; then pass; else fail "restarted with the override"; fi
	assert_file "$T/agentdata/agent/agent.json" "agent enrolled"
	assert_grep "$T/units/wcws-agent.service" "WCWS_EDGE_EXTERNAL_CONTAINER=wcws-control-traefik" "external edge mode"
	apps_berth apps status
	assert_rc 0 "status when on"
	assert_has "on: this server runs your apps too" "status says on"
	assert_has "Node test-node" "status names the node"
	assert_has "ready, 0 service(s)" "status shows readiness"
	# Refused while services run on the node.
	: >"$T/calls.log"
	STUB_NODE_SERVICES=2 apps_berth apps disable --yes
	assert_nonzero "disable with services"
	assert_has "2 service(s) still run" "the refusal says why"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=1" "still on"
	assert_no_grep "$T/calls.log" "remove-local-node" "node untouched"
	assert_file "$T/agent/opt/uninstall-agent.sh" "agent untouched"
	# --force goes through and says what it costs.
	STUB_NODE_SERVICES=2 apps_berth apps disable --force --yes
	assert_rc 0 "disable --force"
	assert_has "2 service(s) will stop being served" "cost stated"
	assert_env "$T/opt/.env" "WCWS_SINGLE_SERVER=0" "switched off"
	assert_grep "$T/calls.log" "remove-local-node --name test-node --yes" "node revoked"
	assert_grep "$T/calls.log" "systemctl disable --now wcws-agent.service" "agent stopped"
	assert_no_file "$T/agent/opt" "agent removed"
	if last_up | grep -q "compose.single-server.yaml"; then fail "the proxy went back to the base file"; else pass; fi
	# Enabling again after a clean disable works the same way.
	apps_berth apps enable --yes
	assert_rc 0 "enable again"
	assert_file "$T/agentdata/agent/agent.json" "agent enrolled again"
	apps_berth apps disable --yes
	assert_rc 0 "disable without services needs no --force"
}

t_apps_uninstall_guard() {
	apps_prepare
	apps_install --with-apps
	assert_rc 0 "install with apps"
	apps_run bash "$T/opt/uninstall.sh" --yes
	assert_nonzero "uninstall while single-server mode is on"
	assert_has "also runs your apps" "the refusal says why"
	assert_has "berth apps disable" "and what to do"
	assert_file "$T/opt/.env" "nothing removed"
	apps_run bash "$T/opt/uninstall.sh" --purge --yes
	assert_rc 0 "uninstall --purge removes the node agent too"
	assert_no_file "$T/agent/opt" "agent removed"
	assert_no_file "$T/opt" "install directory removed"
}

# The host updater runs with everything outside the install directory read-only. A 0.9.2 to 0.9.3 update failed there
# ("could not place the control plane route file ... Read-only file system") and rolled back, and units are not renewed
# by an update, so the route file must still be placed on a host that keeps the old unit.
t_apps_route_file_in_sandbox() {
	apps_prepare
	STUB_UFW=active apps_install --with-apps
	assert_rc 0 "install with apps"
	local route="$T/agentdata/traefik/dynamic/berth-control.yml"
	echo "stale" >"$route"
	: >"$T/calls.log"
	# A write the sandbox refuses: the file must still end up as the release's, through the Docker daemon.
	run env STUB_ROUTE_DIR_READONLY=1 WCWS_AGENT_DATA_DIR="$T/agentdata" bash -c \
		". '$PWD/deploy/release/lib.sh'; INSTALL_DIR='$T/opt'; sync_control_route"
	assert_rc 0 "the route file is placed when the direct write is refused"
	if cmp -s "$route" deploy/traefik/dynamic.single-server.yml; then pass; else fail "the placed route file is the release's"; fi
	assert_grep "$T/calls.log" "docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE" "the helper container is locked down"
	assert_grep "$T/calls.log" ":/src:ro" "the release's file is mounted read-only"
	assert_no_file "$T/agentdata/traefik/dynamic/.berth-control.yml.new" "no temporary file left"
	# With a writable directory nothing needs Docker.
	: >"$T/calls.log"
	echo "stale" >"$route"
	run env WCWS_AGENT_DATA_DIR="$T/agentdata" bash -c ". '$PWD/deploy/release/lib.sh'; INSTALL_DIR='$T/opt'; sync_control_route"
	assert_rc 0 "the route file is placed by a direct write"
	assert_no_grep "$T/calls.log" "docker run" "Docker is not used when the write works"
	# The unit the updater runs under names the agent's directory, and the install renders it.
	assert_grep "$T/units/wcws-updater.service" "ReadWritePaths=$T/opt -$T/agentdata" "the updater may write the route directory"
	assert_grep "$T/units/wcws-updater-auto.service" "ReadWritePaths=$T/opt -$T/agentdata" "so may the unattended updater"
}

t_apps_agent_unit_unchanged() {
	apps_prepare
	local agent_dir="$PKGS/amd64/berth-agent-1.3.0-linux-amd64" args me unit
	me="$(id -un)"
	args=(--prefix "$T/agent/opt" --data-dir "$T/agentdata" --user "$me" --yes --accept-license)
	run env STUB_GOOD_TOKEN=good-token-0123456789 STUB_DATA="$T/agentdata" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}"
	assert_rc 0 "agent install as on a plain app server"
	unit="$T/units/wcws-agent.service"
	sed "s|@USER@|$me|g; s|@DATA@|$T/agentdata|g; s|@PREFIX@|$T/agent/opt|g" "$agent_dir/wcws-agent.service" | grep -v 'WCWS_AGENT_SELF_UPDATE' >"$T/unit.expected"
	grep -v 'WCWS_AGENT_SELF_UPDATE' "$unit" >"$T/unit.actual"
	if cmp -s "$T/unit.expected" "$T/unit.actual"; then pass; else
		fail "the two-server agent unit is the template, unchanged"
		diff "$T/unit.expected" "$T/unit.actual" | head -n 10
	fi
	assert_grep "$unit" "Environment=WCWS_EDGE_BIND=0.0.0.0" "still publishes its own proxy"
	assert_no_grep "$unit" "WCWS_EDGE_EXTERNAL_CONTAINER" "no external proxy setting"
	# The same install in external edge mode differs from it in exactly the proxy lines.
	rm -rf "$T/agentdata" "$T/agent"
	run env STUB_GOOD_TOKEN=good-token-0123456789 STUB_DATA="$T/agentdata" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --external-edge wcws-control-traefik
	assert_rc 0 "agent install with an external edge"
	grep -v 'WCWS_AGENT_SELF_UPDATE' "$unit" >"$T/unit.external"
	if [ "$(diff "$T/unit.expected" "$T/unit.external" | grep -c '^[<>]')" = 5 ]; then pass; else fail "only the proxy comment and setting differ"; fi
	assert_grep "$unit" "Environment=WCWS_EDGE_EXTERNAL_CONTAINER=wcws-control-traefik" "names the proxy"
	assert_no_grep "$unit" "WCWS_EDGE_BIND" "no bind address"
	rm -rf "$T/agentdata" "$T/agent"
	run env STUB_GOOD_TOKEN=good-token-0123456789 STUB_DATA="$T/agentdata" BERTH_JOIN_TOKEN=good-token-0123456789 bash "$agent_dir/install-agent.sh" "${args[@]}" --external-edge "bad name"
	assert_nonzero "invalid container name"
	assert_has "invalid container name" "validated"
}

# ---------------------------------------------------------------------------------------------------------- run

make_stubs
node scripts/release-tool.mjs keygen "$T/key" >/dev/null 2>&1 || {
	echo "cannot create a test key"
	exit 2
}
publish amd64 1.2.3
render "$T/rendered"

test_case render t_render
test_case selftest_vector t_selftest_vector_in_sync
test_case bootstrap_template t_bootstrap_template_refuses
test_case bootstrap_unsigned_mode t_bootstrap_unsigned_mode
test_case bootstrap_signed t_bootstrap_signed_happy_path
test_case bootstrap_tampered_manifest t_bootstrap_tampered_manifest
test_case bootstrap_unsigned_manifest t_bootstrap_unsigned_manifest
test_case bootstrap_wrong_key t_bootstrap_wrong_key
test_case bootstrap_tampered_package t_bootstrap_tampered_package
test_case bootstrap_arch t_bootstrap_arch_handling
# The package verifier accepts the relative links of a pnpm node_modules tree and nothing that could write outside the
# package. Listings are in the GNU tar form the servers produce (this machine's tar prints another form).
t_package_links() {
	local d="$T/links" top="berth-agent-1.0.0-linux-amd64"
	mkdir -p "$d"
	# shellcheck source=../../../deploy/release/verify.sh
	. "$PWD/deploy/release/verify.sh"
	local dirline="drwxr-xr-x 0/0 0 2026-01-01 05:00 $top/app/node_modules/.pnpm/a@1/node_modules/a/"
	local fileline="-rw-r--r-- 0/0 12 2026-01-01 05:00 $top/app/node_modules/.pnpm/a@1/node_modules/a/index.js"
	link() { printf 'lrwxrwxrwx 0/0 0 2026-01-01 05:00 %s -> %s\n' "$1" "$2"; }
	local out

	{ printf '%s\n%s\n' "$dirline" "$fileline"; link "$top/app/node_modules/a" ".pnpm/a@1/node_modules/a"; link "$top/app/node_modules/.pnpm/b@1/node_modules/a" "../../a@1/node_modules/a"; } >"$d/good.txt"
	out="$(link_problem "$d/good.txt" "$top")"
	[ -z "$out" ] && pass || fail "relative links inside the package were refused: $out"

	printf '%s\n' "$(link "$top/app/x" "/etc/passwd")" >"$d/abs.txt"
	out="$(link_problem "$d/abs.txt" "$top")"
	[ -n "$out" ] && pass || fail "an absolute link target was accepted"

	printf '%s\n' "$(link "$top/app/x" "../../../outside")" >"$d/up.txt"
	out="$(link_problem "$d/up.txt" "$top")"
	[ -n "$out" ] && pass || fail "a link that climbs out of the package was accepted"

	printf '%s\n' "$(link "$top/app/x" "../..")" >"$d/top-escape.txt"
	out="$(link_problem "$d/top-escape.txt" "$top")"
	[ -n "$out" ] && pass || fail "a link to the directory above the package was accepted"

	{ link "$top/app/dir" "somewhere"; printf '%s\n' "-rw-r--r-- 0/0 1 2026-01-01 05:00 $top/app/dir/file"; } >"$d/below.txt"
	out="$(link_problem "$d/below.txt" "$top")"
	[ -n "$out" ] && pass || fail "an entry stored below a link was accepted"

	{ link "$top/app/l1" "target"; link "$top/app/l2" "l1/deeper"; } >"$d/through.txt"
	out="$(link_problem "$d/through.txt" "$top")"
	[ -n "$out" ] && pass || fail "a link whose path goes through another link was accepted"

	printf '%s\n' "lrwxrwxrwx weird listing without a date -> x" >"$d/odd.txt"
	out="$(link_problem "$d/odd.txt" "$top")"
	[ -n "$out" ] && pass || fail "a listing line that cannot be read was treated as safe"

	# A sibling whose name starts with the package name is outside the package.
	printf '%s\n' "$(link "$top/app/x" "../../${top}-evil/payload")" >"$d/sibling.txt"
	out="$(link_problem "$d/sibling.txt" "$top")"
	[ -n "$out" ] && pass || fail "a link into a sibling directory with the same name prefix was accepted"

	# `..` after a link the archive itself creates would leave the package once the link is followed.
	{ link "$top/app/l" "deeper/dir"; link "$top/app/m" "l/../../../outside"; } >"$d/dotdot.txt"
	out="$(link_problem "$d/dotdot.txt" "$top")"
	[ -n "$out" ] && pass || fail "a link that goes through another link and then climbs out was accepted"

	# Names with spaces are read whole, and a safe link to such a name is fine.
	{
		printf '%s\n' "drwxr-xr-x 0/0 0 2026-01-01 05:00 $top/app/my dir/"
		link "$top/app/alias" "my dir"
	} >"$d/spaces.txt"
	out="$(link_problem "$d/spaces.txt" "$top")"
	[ -z "$out" ] && pass || fail "a safe link to a name with spaces was refused: $out"

	# A listing in another form (this machine's tar) with no links in the archive is fine: no link, nothing to escape.
	{
		printf '%s\n' "drwxr-xr-x  0 user staff       0 Nov 16 16:51 $top/"
		printf '%s\n' "-rw-r--r--  0 user staff      12 Nov 16 16:51 $top/VERSION"
	} >"$d/bsd-nolinks.txt"
	out="$(link_problem "$d/bsd-nolinks.txt" "$top")"
	[ -z "$out" ] && pass || fail "a plain archive in another listing form was refused: $out"

	# The same unreadable lines next to a link cannot be checked for entries below that link, so they are refused.
	{
		printf '%s\n' "-rw-r--r--  0 user staff      12 Nov 16 16:51 $top/VERSION"
		link "$top/app/alias" "target"
	} >"$d/bsd-links.txt"
	out="$(link_problem "$d/bsd-links.txt" "$top")"
	[ -n "$out" ] && pass || fail "an archive with links and unreadable lines was accepted"
}

test_case bootstrap_not_root t_bootstrap_not_root
test_case bootstrap_plain t_bootstrap_plain_output
test_case licence_required t_licence_required
test_case licence_interactive t_licence_interactive
test_case licence_changed t_licence_changed_gates_upgrade
test_case install_noninteractive t_noninteractive_install
test_case preflight t_preflight_failures
test_case idempotent t_idempotent_rerun
test_case output_modes t_output_plain_and_color
test_case gum t_gum_prompts
test_case docker_install t_docker_install
test_case firewall t_firewall
test_case helper_uninstall t_helper_and_uninstall
test_case agent t_agent_installer
test_case release_contents t_release_contents
test_case package_links t_package_links
test_case apps_install t_apps_install
test_case apps_no_apps_parity t_apps_no_apps_parity
test_case apps_refusals t_apps_refusals
test_case apps_rerun t_apps_idempotent_rerun
test_case apps_pending t_apps_setup_pending
test_case apps_interactive t_apps_interactive_default
test_case apps_berth t_apps_berth_commands
test_case apps_uninstall t_apps_uninstall_guard
test_case apps_agent_unit t_apps_agent_unit_unchanged
test_case apps_route_sandbox t_apps_route_file_in_sandbox

printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
[ -z "${KEEP:-}" ] || printf 'kept %s\n' "$T"
[ "$FAILED" = 0 ]
