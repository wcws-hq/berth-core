#!/usr/bin/env bash
# Berth installer for the control plane. Normally started by the bootstrap (curl -fsSL https://get.<domain>/install |
# sudo sh), but you can also run it from the extracted release directory as root:
#
#   sudo ./install.sh [--domain app.example.com] [--email you@example.com] [--yes] [--accept-license]
#
# Without options it asks for what it needs. Options (most also read from the environment):
#   --domain NAME        public DNS name of this server (WCWS_DOMAIN); asked for when missing
#   --email ADDRESS      Let's Encrypt registration email (WCWS_ACME_EMAIL); asked for when missing
#   --dir DIR            install directory (WCWS_INSTALL_DIR, default /opt/wcws-control)
#   --update-url URL     https URL of release.json for updates (WCWS_UPDATE_MANIFEST_URL, see docs/RELEASING.md)
#   --http-port N  --https-port N  --gateway-port N    host ports (defaults 80, 443, 4443)
#   --accept-license     accept the licence (LICENSE) without the prompt; needed when there is no terminal
#   --yes, -y            answer yes to every other question (install Docker if missing, open firewall ports)
#   --with-apps          also run your apps on this server (single-server mode): the control plane's proxy serves them
#                        and a local node agent deploys them. Asked when there is a terminal and ports 80 and 443 are free
#   --no-apps            control plane only, as before; add app servers later (Servers > Add server)
#   --node-name NAME     name of this server's node with --with-apps (default: the host name)
#   --no-updater         do not set up the host updater and its systemd units
#   --skip-dns           skip the check that the domain points at this server
#   --plain              no colour, no animation, ASCII only (also automatic when output is not a terminal or
#                        NO_COLOR is set); --no-color only turns colour off
# Safe to run again: an existing .env (and its secrets) is kept, the release is upgraded or repaired in place. Every
# command's output goes to <install dir>/logs/install-<time>.log. Berth's installer sends nothing anywhere except the
# one public IP lookup of the DNS check (api.ipify.org, skip it with --skip-dns).
set -euo pipefail
umask 077

PRODUCT="Berth" # the product name shown by this installer; the one place to change it

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${WCWS_INSTALL_DIR:-/opt/wcws-control}"
DOMAIN="${WCWS_DOMAIN:-}"
EMAIL="${WCWS_ACME_EMAIL:-}"
UPDATE_URL="${WCWS_UPDATE_MANIFEST_URL:-}"
HTTP_PORT="" HTTPS_PORT="" GATEWAY_PORT=""
WITH_UPDATER=1
ACCEPT_LICENSE=0
SKIP_DNS=0
APPS="" # 1 (--with-apps), 0 (--no-apps), empty: what .env says, else ask
NODE_NAME="${BERTH_NODE_NAME:-}"
UI_YES=0
UI_PLAIN=0

usage() { sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
argerr() {
	printf 'error: %s\n' "$1" >&2
	exit 1
}

while [ $# -gt 0 ]; do
	case "$1" in
	--dir | --domain | --email | --update-url | --http-port | --https-port | --gateway-port)
		[ $# -ge 2 ] || argerr "$1 needs a value"
		case "$1" in
		--dir) INSTALL_DIR="$2" ;;
		--domain) DOMAIN="$2" ;;
		--email) EMAIL="$2" ;;
		--update-url) UPDATE_URL="$2" ;;
		--http-port) HTTP_PORT="$2" ;;
		--https-port) HTTPS_PORT="$2" ;;
		--gateway-port) GATEWAY_PORT="$2" ;;
		esac
		shift 2
		;;
	--no-updater)
		WITH_UPDATER=0
		shift
		;;
	--with-apps)
		APPS=1
		shift
		;;
	--no-apps)
		APPS=0
		shift
		;;
	--node-name)
		[ $# -ge 2 ] || argerr "$1 needs a value"
		NODE_NAME="$2"
		shift 2
		;;
	--accept-license)
		ACCEPT_LICENSE=1
		shift
		;;
	--yes | -y)
		UI_YES=1
		shift
		;;
	--skip-dns)
		SKIP_DNS=1
		shift
		;;
	--plain)
		UI_PLAIN=1
		shift
		;;
	--no-color)
		export NO_COLOR=1
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*) argerr "unknown option: $1 (see --help)" ;;
	esac
done

# Verify the release before running anything else from it. (This script is already loaded; every other file, lib.sh and
# ui.sh included, is checked here first.) The checksums catch damage in transit; the bootstrap has already checked
# the signed manifest and the SHA-256 of the whole archive.
if command -v sha256sum >/dev/null 2>&1; then
	CHECK=(sha256sum --check --quiet SHA256SUMS)
elif command -v shasum >/dev/null 2>&1; then
	CHECK=(shasum -a 256 --check --quiet SHA256SUMS)
else
	argerr "sha256sum or shasum is required"
fi
(cd "$SRC" && "${CHECK[@]}") || argerr "checksum mismatch: the release is damaged or has been modified; download it again"

# shellcheck source=lib.sh
. "$SRC/lib.sh"
# shellcheck source=../../scripts/installer/ui.sh
. "$SRC/ui.sh"
UI_PRODUCT="$PRODUCT"
SETUP_URL=""   # the first-run link, once it was shown while waiting for the owner account
APPS_STATE=""  # after step_local_apps: empty (done), setup (waiting for the owner account) or failed

VERSION="$(tr -d '[:space:]' <"$SRC/VERSION")"
[ -n "$VERSION" ] || die "VERSION is empty"
PKG_ARCH="$(tr -d '[:space:]' <"$SRC/ARCH")"
ENV_FILE="$INSTALL_DIR/.env"
FAILS=0
WARNS=0
NEED_DOCKER=0
PKG_MANAGER=""
FIREWALL=""
FW_PORTS=""
INSTALLED_VERSION=""

# ----------------------------------------------------------------------------------------------------- licence

step_license() {
	local new accepted reply="" when saved_yes
	new="$(license_version "$SRC/LICENSE")"
	[ -n "$new" ] || ui_die "This release has no Licence-Version in its LICENSE file"
	accepted="$(license_accepted_version "$INSTALL_DIR")"
	ui_section "Licence"
	if [ "$accepted" = "$new" ]; then
		when="$(sed -n 's/^accepted_at=//p' "$INSTALL_DIR/license-accepted" | head -n 1)"
		ui_ok "Licence version $new was accepted on ${when:-an earlier install}"
		return 0
	fi
	[ -z "$accepted" ] || ui_info "The licence changed (you accepted version $accepted, this release has version $new)."
	ui_info "$PRODUCT core is licensed under Apache-2.0. You may install, modify,"
	ui_info "redistribute and host it commercially under those terms. There is no warranty."
	ui_info "Third-party components keep their own licences (THIRD_PARTY_NOTICES.md)."
	ui_info "Full text: $SRC/LICENSE"
	if [ "$ACCEPT_LICENSE" = 1 ]; then
		ui_ok "Licence version $new accepted with --accept-license"
		LICENSE_TO_RECORD=1
		return 0
	fi
	[ -n "$UI_IN" ] || ui_die "The licence must be accepted" \
		"There is no terminal to ask on. Read $SRC/LICENSE, then run again with --accept-license."
	if ui_confirm "Read the full licence now?" n; then
		"${PAGER:-less}" "$SRC/LICENSE" <"$UI_IN" 2>/dev/null || cat "$SRC/LICENSE"
	fi
	saved_yes="$UI_YES"
	UI_YES=0 # --yes never accepts a licence
	ui_confirm "Do you accept the licence?" n || reply=no
	UI_YES="$saved_yes"
	[ -z "$reply" ] || ui_die "The licence was not accepted, so nothing was installed"
	ui_ok "Licence version $new accepted"
	LICENSE_TO_RECORD=1
}
LICENSE_TO_RECORD=0

# ------------------------------------------------------------------------------------------------------ inputs

valid_domain() { ui_valid_domain "$1" && [ "$1" != control.example.com ]; }

step_inputs() {
	local name
	if [ -f "$ENV_FILE" ]; then
		# What an earlier install chose stays: single-server mode is only ever changed on purpose, never inferred.
		if [ "$(env_get "$ENV_FILE" WCWS_SINGLE_SERVER)" = 1 ]; then
			[ "$APPS" != 0 ] || ui_die "--no-apps does not turn single-server mode off" "This server already runs apps. To switch it off, run: sudo berth apps disable"
			APPS=1
		fi
		[ -n "$NODE_NAME" ] || NODE_NAME="$(env_get "$ENV_FILE" WCWS_LOCAL_NODE_NAME)"
		INSTALLED_VERSION="$(env_get "$ENV_FILE" WCWS_VERSION)"
		if [ -z "$DOMAIN" ]; then
			DOMAIN="$(env_get "$ENV_FILE" WCWS_DOMAIN)"
			[ "$DOMAIN" != control.example.com ] || DOMAIN=""
		fi
		if [ -z "$EMAIL" ]; then
			EMAIL="$(env_get "$ENV_FILE" WCWS_ACME_EMAIL)"
			[ "$EMAIL" != ops@example.com ] || EMAIL=""
		fi
	fi
	[ -n "$HTTP_PORT" ] || HTTP_PORT="$(env_value WCWS_HTTP_PORT)"
	[ -n "$HTTPS_PORT" ] || HTTPS_PORT="$(env_value WCWS_HTTPS_PORT)"
	[ -n "$GATEWAY_PORT" ] || GATEWAY_PORT="$(env_value WCWS_GATEWAY_PORT)"
	[ -n "$HTTP_PORT" ] || HTTP_PORT=80
	[ -n "$HTTPS_PORT" ] || HTTPS_PORT=443
	[ -n "$GATEWAY_PORT" ] || GATEWAY_PORT=4443

	ui_section "Your details"
	if [ -z "$DOMAIN" ]; then
		ui_dim "Create a DNS A record for this name that points at this server first (for example app.example.com)."
		ui_ask DOMAIN "Public DNS name of this server" "" valid_domain "a DNS name such as app.example.com" ||
			ui_die "No domain given" "Run again with --domain app.example.com"
	fi
	valid_domain "$DOMAIN" || ui_die "'$DOMAIN' is not a valid public DNS name" "Use something like app.example.com (not an IP address)."
	if [ -z "$EMAIL" ]; then
		ui_ask EMAIL "Email for Let's Encrypt expiry notices" "" ui_valid_email "an email address such as you@example.com" ||
			ui_die "No email given" "Run again with --email you@example.com"
	fi
	ui_valid_email "$EMAIL" || ui_die "'$EMAIL' is not a valid email address"
	for name in "$HTTP_PORT" "$HTTPS_PORT" "$GATEWAY_PORT"; do
		ui_valid_port "$name" || ui_die "'$name' is not a valid port (1 to 65535)"
	done
	if [ -n "$UPDATE_URL" ] && ! [[ "$UPDATE_URL" =~ ^https://[^[:space:]]+$ ]]; then
		ui_die "--update-url must be an https URL"
	fi
	ui_ok "Domain $DOMAIN"
	ui_ok "Email $EMAIL"
}

# --------------------------------------------------------------------------------------------------- preflight

pf() { # pf <ok|warn|fail|skip> <label> <value> [hint]
	case "$1" in warn) WARNS=$((WARNS + 1)) ;; fail) FAILS=$((FAILS + 1)) ;; esac
	ui_check "$@"
}

env_value() { if [ -f "$ENV_FILE" ]; then env_get "$ENV_FILE" "$1"; fi; }

os_field() { # os_field <NAME>: a variable from os-release, empty when unknown
	# shellcheck disable=SC1090
	( . "${BERTH_OS_RELEASE_FILE:-/etc/os-release}" 2>/dev/null && eval "printf '%s' \"\${$1:-}\"") || true
}

listening() { # listening <port>: something accepts connections on it
	local p="$1"
	if command -v ss >/dev/null 2>&1; then
		ss -ltn 2>/dev/null | awk -v p="$p" '$4 ~ (":" p "$") { f = 1 } END { exit !f }'
	elif command -v netstat >/dev/null 2>&1; then
		netstat -ltn 2>/dev/null | awk -v p="$p" '$4 ~ (":" p "$") { f = 1 } END { exit !f }'
	else
		(exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null
	fi
}

ours() { # ours: this installation's own stack is running (so its ports are ours)
	[ -f "$INSTALL_DIR/compose.yaml" ] && command -v docker >/dev/null 2>&1 &&
		[ -n "$(compose ps -q traefik 2>/dev/null)" ]
}

dns_ips() { # dns_ips <name>: the IPv4 addresses the name resolves to
	if command -v getent >/dev/null 2>&1; then
		getent ahostsv4 "$1" 2>/dev/null | awk '{ print $1 }' | sort -u
	elif command -v dig >/dev/null 2>&1; then
		dig +short +time=3 +tries=1 A "$1" 2>/dev/null | grep -E '^[0-9.]+$' || true
	elif command -v host >/dev/null 2>&1; then
		host -t A "$1" 2>/dev/null | awk '/has address/ { print $NF }'
	fi
}

local_ips() {
	if command -v hostname >/dev/null 2>&1; then hostname -I 2>/dev/null | tr ' ' '\n' || true; fi
}

check_dns() {
	local resolved server="" public="" ip
	if [ "$SKIP_DNS" = 1 ]; then
		pf skip "DNS" "$DOMAIN (skipped with --skip-dns)"
		return 0
	fi
	resolved="$(dns_ips "$DOMAIN" | tr '\n' ' ' | sed 's/ *$//')"
	if [ -z "$resolved" ]; then
		pf warn "DNS" "$DOMAIN does not resolve yet" "Create an A record for it pointing at this server. Let's Encrypt needs it to work."
		return 0
	fi
	server="$(local_ips | tr '\n' ' ')"
	for ip in $resolved; do
		case " $server " in *" $ip "*)
			pf ok "DNS" "$DOMAIN -> $ip (this server)"
			return 0
			;;
		esac
	done
	public="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || true)"
	for ip in $resolved; do
		if [ -n "$public" ] && [ "$ip" = "$public" ]; then
			pf ok "DNS" "$DOMAIN -> $ip (this server)"
			return 0
		fi
	done
	pf warn "DNS" "$DOMAIN -> $resolved, but this server is ${public:-${server:-unknown}}" \
		"Point the A record at this server and, if you use a proxy such as Cloudflare, turn it off until the certificate is issued."
}

step_preflight() {
	local mem_mb disk_gb dir dver cver osv port label busy cpu
	ui_section "Checking this server"
	if [ "$(uname -s)" != Linux ]; then
		pf fail "System" "$(uname -s)" "$PRODUCT installs on Linux servers only."
	else
		osv="$(os_field PRETTY_NAME)"
		pf ok "System" "${osv:-Linux} ($(uname -m))"
	fi
	case "$(os_field ID) $(os_field ID_LIKE)" in
	*debian* | *ubuntu*) PKG_MANAGER=apt ;;
	*fedora* | *rhel* | *centos* | *rocky* | *almalinux*) PKG_MANAGER=dnf ;;
	esac
	case "$(uname -m)" in
	x86_64 | amd64) cpu=amd64 ;;
	aarch64 | arm64) cpu=arm64 ;;
	*) cpu="$(uname -m)" ;;
	esac
	if [ "$cpu" = "$PKG_ARCH" ]; then
		pf ok "CPU" "$cpu, matches this release"
	else
		pf fail "CPU" "this server is $cpu, this release is built for $PKG_ARCH" "Download the $cpu release instead (the bootstrap picks it for you)."
	fi
	if [ "$(id -u)" = 0 ]; then pf ok "Privileges" "root"; else pf fail "Privileges" "not root" "Run it with sudo."; fi

	mem_mb="$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' "${BERTH_MEMINFO_FILE:-/proc/meminfo}" 2>/dev/null || true)"
	mem_mb="${mem_mb:-0}"
	if [ "$mem_mb" -ge 1900 ]; then
		pf ok "Memory" "$mem_mb MB"
	elif [ "$mem_mb" -ge 900 ]; then
		pf warn "Memory" "$mem_mb MB" "2 GB is the recommended minimum; it may be slow or run out of memory."
	else
		pf fail "Memory" "$mem_mb MB" "At least 1 GB is required, 2 GB or more is recommended."
	fi
	dir="$INSTALL_DIR"
	while [ ! -d "$dir" ] && [ "$dir" != / ]; do dir="$(dirname "$dir")"; done
	disk_gb="$(df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { printf "%d", $4 / 1048576 }')"
	disk_gb="${disk_gb:-0}"
	if [ "$disk_gb" -ge 10 ]; then
		pf ok "Disk" "$disk_gb GB free for $INSTALL_DIR"
	elif [ "$disk_gb" -ge 4 ]; then
		pf warn "Disk" "$disk_gb GB free for $INSTALL_DIR" "10 GB or more is recommended (images, backups, your apps)."
	else
		pf fail "Disk" "$disk_gb GB free for $INSTALL_DIR" "At least 4 GB are needed to load the images."
	fi

	dver="" cver=""
	if command -v docker >/dev/null 2>&1; then
		dver="$(docker --version 2>/dev/null | sed -n 's/^Docker version \([0-9][0-9.]*\).*/\1/p')"
		cver="$(docker compose version --short 2>/dev/null | sed 's/^v//' || true)"
	fi
	if [ -z "$dver" ] || [ -z "$cver" ]; then
		NEED_DOCKER=1
		if [ -n "$PKG_MANAGER" ] && [ "$(id -u)" = 0 ]; then
			pf warn "Docker" "$([ -n "$dver" ] && printf 'Docker %s without the Compose plugin' "$dver" || printf 'not installed')" "The installer can install it with $PKG_MANAGER (you will be asked)."
		else
			pf fail "Docker" "Docker Engine with the Compose plugin is missing" "Install it from https://docs.docker.com/engine/install/ and run this again."
		fi
	elif [ "${dver%%.*}" -lt 20 ]; then
		pf fail "Docker" "Docker $dver, Compose $cver" "Docker 24 or newer is required."
	elif ! docker info >/dev/null 2>&1; then
		pf fail "Docker" "Docker $dver is installed but the daemon is not running" "Start it with: systemctl enable --now docker"
	elif [ "${dver%%.*}" -lt 24 ]; then
		pf warn "Docker" "Docker $dver, Compose $cver" "Docker 24 or newer is recommended."
	else
		pf ok "Docker" "Docker $dver, Compose $cver"
	fi

	if command -v openssl >/dev/null 2>&1; then
		if updater_requirements >/dev/null 2>&1; then
			pf ok "OpenSSL" "$(openssl version | awk '{ print $1, $2 }') (can verify updates)"
		else
			pf warn "OpenSSL" "$(openssl version | awk '{ print $1, $2 }')" "UI updates need OpenSSL 3, curl and jq; without them the updater is skipped and upgrades stay manual."
		fi
	else
		pf warn "OpenSSL" "not installed" "UI updates need OpenSSL 3, curl and jq; without them the updater is skipped."
	fi
	if [ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ]; then
		pf ok "systemd" "present"
	else
		pf warn "systemd" "not running" "The host updater needs systemd; upgrades stay manual (./upgrade.sh)."
	fi

	for port in "$HTTP_PORT:HTTP (certificates)" "$HTTPS_PORT:HTTPS (web UI)" "$GATEWAY_PORT:agents (mTLS)"; do
		label="${port#*:}"
		port="${port%%:*}"
		busy=0
		if listening "$port"; then busy=1; fi
		if [ "$busy" = 0 ]; then
			pf ok "Port $port" "free, $label"
		elif ours; then
			pf ok "Port $port" "in use by this $PRODUCT installation, $label"
		else
			pf fail "Port $port" "already in use ($label)" "Stop what uses it, or pick another with --http-port, --https-port or --gateway-port."
		fi
	done
	if [ "$HTTP_PORT" != 80 ] || [ "$HTTPS_PORT" != 443 ]; then
		pf warn "Certificates" "Let's Encrypt validates on ports 80 and 443" "With other ports a certificate only works behind a proxy that forwards 80 and 443."
	fi
	check_dns

	if [ "$FAILS" -gt 0 ]; then
		ui_die "$FAILS check(s) failed, nothing was changed" "Fix the lines marked $G_FAIL above and run the installer again."
	fi
	if [ "$WARNS" -gt 0 ]; then ui_dim "$WARNS warning(s): they do not stop the install."; fi
}

# ------------------------------------------------------------------------------------------------------------ apps

valid_node_name() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; }

# apps_blockers: one line per reason this machine cannot also run apps (apps_conflicts and apps_requirements are in lib.sh).
apps_blockers() {
	local fresh=1
	[ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ] || printf '%s\n' "systemd is not running (the node agent is a systemd service)"
	apps_requirements
	[ "$(env_value WCWS_SINGLE_SERVER)" != 1 ] || fresh=0
	if [ "$NEED_DOCKER" = 0 ]; then apps_conflicts "$fresh"; fi
}

# step_apps: decide whether this server also runs apps. --with-apps and --no-apps decide; an earlier install's choice is
# kept; otherwise it is asked, with yes as the default, but only at a terminal, on a machine whose ports are free and where
# nothing stands in the way. Without a terminal, and with --yes (which accepts the plan, it does not choose apps), and without a
# flag the answer is no: the installer then does what it always did.
step_apps() {
	local blockers line
	[ "$APPS" != 0 ] || return 0
	blockers="$(apps_blockers)"
	if [ -z "$APPS" ]; then
		if [ -z "$UI_IN" ] || [ "$UI_YES" = 1 ] || listening "$HTTP_PORT" || listening "$HTTPS_PORT"; then
			APPS=0
			return 0
		fi
		ui_section "Apps on this server"
		if [ -n "$blockers" ]; then
			ui_info "Running your apps on this server too is not possible here:"
			while IFS= read -r line; do ui_dim "  $line"; done <<<"$blockers"
			APPS=0
			return 0
		fi
		ui_info "$PRODUCT can run your apps on this same server: one machine for the control plane and your apps."
		ui_dim "You can add more servers later (Servers > Add server). Answer no for a control plane only."
		if ! ui_confirm "Run your apps on this server too?" y; then
			APPS=0
			return 0
		fi
		APPS=1
	elif [ -n "$blockers" ]; then
		ui_section "Apps on this server"
		while IFS= read -r line; do pf fail "Apps" "$line"; done <<<"$blockers"
		ui_die "$FAILS check(s) failed, nothing was changed" "Fix the lines marked $G_FAIL above, or install the control plane alone with --no-apps."
	fi
	[ -n "$NODE_NAME" ] || NODE_NAME="$(hostname)"
	NODE_NAME="${NODE_NAME:0:64}"
	valid_node_name "$NODE_NAME" || ui_die "'$NODE_NAME' is not a usable node name" "Use letters, digits, dots, dashes and underscores (up to 64), for example --node-name my-server."
	ui_ok "Apps on this server: yes, as the node $NODE_NAME"
}

# ----------------------------------------------------------------------------------------------- plan, Docker

docker_manual() {
	ui_die "Docker is needed and was not installed" \
		"Install Docker Engine and the Compose plugin for your system:" \
		"  https://docs.docker.com/engine/install/  (choose your distribution, then 'Install using the apt/dnf repository')" \
		"Check it with: docker --version && docker compose version && docker info" \
		"Then run this installer again."
}

install_docker() {
	local pkgs="" policy
	ui_section "Installing Docker"
	case "$PKG_MANAGER" in
	apt)
		export DEBIAN_FRONTEND=noninteractive
		ui_run "Refreshing the package lists" apt-get update || docker_manual
		policy="$(apt-cache policy docker-compose-v2 2>/dev/null || true)"
		if grep -q 'Candidate: [^(]' <<<"$policy"; then
			pkgs="docker.io docker-compose-v2"
		else
			policy="$(apt-cache policy docker-compose-plugin 2>/dev/null || true)"
			if grep -q 'Candidate: [^(]' <<<"$policy"; then pkgs="docker.io docker-compose-plugin"; fi
		fi
		;;
	dnf)
		if dnf -q list --available moby-engine docker-compose >/dev/null 2>&1; then
			pkgs="moby-engine docker-compose"
		elif dnf -q list --available docker docker-compose-plugin >/dev/null 2>&1; then
			pkgs="docker docker-compose-plugin"
		fi
		;;
	esac
	if [ -z "$pkgs" ]; then
		ui_warn "$PKG_MANAGER has no Docker packages with the Compose v2 plugin on this system."
		docker_manual
	fi
	# shellcheck disable=SC2086 # pkgs is a short list of package names
	if [ "$PKG_MANAGER" = apt ]; then
		ui_run "Installing $pkgs" apt-get install -y $pkgs || docker_manual
	else
		ui_run "Installing $pkgs" dnf install -y $pkgs || docker_manual
	fi
	if [ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ]; then
		ui_run "Starting the Docker service" systemctl enable --now docker || docker_manual
	fi
	ui_run "Checking Docker and Compose" bash -c 'docker --version && docker compose version && docker info' || docker_manual
}

open_ports_in_firewall() {
	local p
	case "$FIREWALL" in
	ufw)
		for p in $FW_PORTS; do ui_run "ufw allow $p/tcp" ufw allow "$p/tcp" || ui_warn "could not open $p in ufw"; done
		;;
	firewalld)
		for p in $FW_PORTS; do ui_run "firewalld add $p/tcp" firewall-cmd --permanent --add-port="$p/tcp" || ui_warn "could not open $p in firewalld"; done
		ui_run "Reloading firewalld" firewall-cmd --reload || true
		;;
	esac
}

detect_firewall() {
	local p missing="" rules=""
	if command -v ufw >/dev/null 2>&1; then rules="$(ufw status 2>/dev/null || true)"; fi
	if grep -q '^Status: active' <<<"$rules"; then
		FIREWALL=ufw
		for p in "$HTTP_PORT" "$HTTPS_PORT" "$GATEWAY_PORT"; do
			grep -Eq "^$p(/tcp)?[[:space:]]+ALLOW" <<<"$rules" || missing="$missing $p"
		done
	elif command -v firewall-cmd >/dev/null 2>&1 && [ "$(firewall-cmd --state 2>/dev/null || true)" = running ]; then
		FIREWALL=firewalld
		for p in "$HTTP_PORT" "$HTTPS_PORT" "$GATEWAY_PORT"; do
			firewall-cmd --query-port="$p/tcp" >/dev/null 2>&1 || missing="$missing $p"
		done
	fi
	FW_PORTS="${missing# }"
}

step_plan() {
	local -a lines=()
	detect_firewall
	if [ -n "$INSTALLED_VERSION" ] && [ "$INSTALLED_VERSION" != "$VERSION" ]; then
		lines+=("Upgrade $PRODUCT $INSTALLED_VERSION -> $VERSION (database backup first)")
	elif [ -n "$INSTALLED_VERSION" ]; then
		lines+=("Repair or refresh the existing $PRODUCT $VERSION installation")
	else
		lines+=("Install $PRODUCT $VERSION ($PKG_ARCH)")
	fi
	lines+=("Install directory  $INSTALL_DIR" "Web UI             https://$DOMAIN" "Let's Encrypt email $EMAIL"
		"Ports              $HTTP_PORT, $HTTPS_PORT, $GATEWAY_PORT")
	if [ "$APPS" = 1 ]; then lines+=("Apps               on this server too (single-server mode), node $NODE_NAME"); fi
	[ "$NEED_DOCKER" = 0 ] || lines+=("Will install Docker with $PKG_MANAGER")
	[ -z "$FW_PORTS" ] || lines+=("Will open ports $FW_PORTS in $FIREWALL")
	if [ "$WITH_UPDATER" = 1 ]; then lines+=("Set up the update service (systemd)"); fi
	lines+=("Add the 'berth' command (status, update, backup, logs)")
	ui_section "Plan"
	ui_box "Ready to install" "${lines[@]}"
	if [ -z "$UI_IN" ] && [ "$UI_YES" != 1 ]; then
		ui_die "There is no terminal to confirm on" "Run again with --yes to go ahead."
	fi
	ui_confirm "Continue?" y || ui_die "Cancelled, nothing was changed"
}

step_docker() {
	[ "$NEED_DOCKER" = 1 ] || return 0
	ui_section "Docker"
	ui_info "Docker Engine with the Compose plugin is not installed. It will be installed from your distribution's"
	ui_info "packages with $PKG_MANAGER. Nothing is downloaded from anywhere else."
	ui_confirm "Install Docker now?" y || docker_manual
	install_docker
}

step_firewall() {
	[ -n "$FW_PORTS" ] || return 0
	ui_section "Firewall"
	ui_info "$FIREWALL is active and does not allow port(s) $FW_PORTS. $PRODUCT needs them reachable."
	if ui_confirm "Open $FW_PORTS in $FIREWALL?" y; then
		open_ports_in_firewall
	else
		ui_warn "Skipped. Open the ports yourself, or Let's Encrypt and agents cannot connect."
	fi
}

# ---------------------------------------------------------------------------------------------------- install

wait_for_control_plane() {
	wait_healthy control-plane 240 && return 0
	compose logs --no-color --tail 40 control-plane
	return 1
}

backup_before_upgrade() { WCWS_INSTALL_DIR="$INSTALL_DIR" "$INSTALL_DIR/backup-db.sh" --keep 30; }

install_updater() {
	local unit unit_dir="${BERTH_UNIT_DIR:-/etc/systemd/system}" bin_dir="${BERTH_BIN_DIR:-/usr/local/bin}"
	for unit in wcws-updater.path wcws-updater.service wcws-updater-auto.service wcws-updater-auto.timer; do
		sed -e "s|@INSTALL_DIR@|$INSTALL_DIR|g" -e "s|@AGENT_DATA@|$(agent_data_dir)|g" "$INSTALL_DIR/systemd/$unit" >"$unit_dir/$unit"
		chmod 0644 "$unit_dir/$unit"
	done
	printf '#!/bin/sh\nexec "%s/wcws-updater.sh" "$@"\n' "$INSTALL_DIR" >"$bin_dir/wcws-updater"
	chmod 0755 "$bin_dir/wcws-updater"
	systemctl daemon-reload
	systemctl enable --now wcws-updater.path wcws-updater-auto.timer
	"$INSTALL_DIR/wcws-updater.sh" register
}

step_updater() {
	local missing
	UPDATER_LINE="Updates from the UI: not set up (--no-updater). Upgrades: sudo berth update."
	[ "$WITH_UPDATER" = 1 ] || return 0
	ui_section "Updates"
	if ! missing="$(updater_requirements)"; then
		ui_warn "The update service was not installed, this server lacks what it needs:"
		printf '    %s\n' "$missing" >&2
		ui_warn "Install the missing tools (for example: apt-get install curl jq openssl) and run the installer again."
		UPDATER_LINE="Updates from the UI: not set up (missing tools). Upgrades: sudo berth update."
	elif [ "$(id -u)" = 0 ] && [ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ] && [[ "$INSTALL_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
		ui_run "Setting up the update service" install_updater || ui_die "Could not set up the update service" "Re-run with --no-updater to skip it."
		UPDATER_LINE="Updates: Settings > Updates in the UI, or: sudo berth update"
		if ! grep -qs 'BEGIN PUBLIC KEY' "$INSTALL_DIR/release-public-key.pem"; then
			UPDATER_LINE="Updates: installed, but this build pins no release key, so every update will be refused (docs/RELEASING.md)."
		fi
	else
		ui_warn "The update service was not installed: it needs root, systemd and an absolute install path of letters, digits and . _ - /"
		UPDATER_LINE="Updates from the UI: not set up (needs root and systemd). Upgrades: sudo berth update."
	fi
}

step_install() {
	ui_section "Installing"
	mkdir -p "$INSTALL_DIR" 2>/dev/null || ui_die "Cannot create $INSTALL_DIR" "Run with sudo, or pass --dir."
	chmod 0750 "$INSTALL_DIR"
	ui_log_set "$INSTALL_DIR/logs/install-$(date -u +%Y%m%dT%H%M%SZ).log"
	chmod 0750 "$INSTALL_DIR/logs"
	if [ "$LICENSE_TO_RECORD" = 1 ]; then
		license_record "$INSTALL_DIR" "$SRC/LICENSE"
		ui_ok "Recorded licence acceptance (version $(license_version "$SRC/LICENSE")) in $INSTALL_DIR/license-accepted"
	fi
	if [ -n "$INSTALLED_VERSION" ] && [ "$INSTALLED_VERSION" != "$VERSION" ] && [ -x "$INSTALL_DIR/backup-db.sh" ] &&
		[ -n "$(compose ps -q control-plane 2>/dev/null)" ]; then
		ui_run "Backing up the database before the upgrade" backup_before_upgrade ||
			ui_die "The backup failed, so the upgrade was not started" "See the log for the reason."
	fi
	install_release_files "$SRC" "$INSTALL_DIR"
	ensure_update_dirs "$INSTALL_DIR"
	ui_ok "Program files installed in $INSTALL_DIR"

	if [ ! -f "$ENV_FILE" ]; then
		cp "$SRC/.env.example" "$ENV_FILE"
		chmod 600 "$ENV_FILE"
		ui_ok "Created $ENV_FILE (mode 600)"
	else
		ui_ok "Kept your existing $ENV_FILE"
	fi
	env_set "$ENV_FILE" WCWS_DOMAIN "$DOMAIN"
	env_set "$ENV_FILE" WCWS_ACME_EMAIL "$EMAIL"
	env_set "$ENV_FILE" WCWS_VERSION "$VERSION"
	[ "$HTTP_PORT" = 80 ] || env_set "$ENV_FILE" WCWS_HTTP_PORT "$HTTP_PORT"
	[ "$HTTPS_PORT" = 443 ] || env_set "$ENV_FILE" WCWS_HTTPS_PORT "$HTTPS_PORT"
	[ "$GATEWAY_PORT" = 4443 ] || env_set "$ENV_FILE" WCWS_GATEWAY_PORT "$GATEWAY_PORT"
	if [ -z "$(env_get "$ENV_FILE" WCWS_DB_PASSWORD)" ]; then
		env_set "$ENV_FILE" WCWS_DB_PASSWORD "$(random_hex 24)"
		ui_ok "Generated the database password"
	fi
	if [ -n "$UPDATE_URL" ]; then env_set "$ENV_FILE" WCWS_UPDATE_MANIFEST_URL "$UPDATE_URL"; fi
	chmod 600 "$ENV_FILE"
	if [ "$APPS" = 1 ]; then
		env_set "$ENV_FILE" WCWS_SINGLE_SERVER 1
		[ -z "${WCWS_AGENT_DATA_DIR:-}" ] || env_set "$ENV_FILE" WCWS_AGENT_DATA_DIR "$WCWS_AGENT_DATA_DIR"
		env_set "$ENV_FILE" WCWS_LOCAL_NODE_NAME "$NODE_NAME"
		ui_run "Preparing the account and directories for the node agent" prepare_edge_dirs ||
			ui_die "Could not prepare the directories for the node agent" "See the log for the reason."
		ui_run "Placing the route file of the web UI" sync_control_route ||
			ui_die "Could not place the route file of the web UI" "See the log for the reason."
	fi

	ui_run "Loading the images (about a minute)" docker load --input "$SRC/images.tar" || ui_die "Could not load the images" "Is the disk full? (df -h)"
	ui_run "Validating the configuration" compose config --quiet || ui_die "docker compose rejected the configuration" "Check $ENV_FILE."
	ui_run "Starting $PRODUCT $VERSION" compose up --detach --remove-orphans || ui_die "docker compose could not start the stack" "Is another service using port $HTTP_PORT, $HTTPS_PORT or $GATEWAY_PORT?"
	ui_run "Waiting for the control plane to become healthy" wait_for_control_plane ||
		ui_die "The control plane did not become healthy" "Recent output is above and in the log; also: docker compose logs (in $INSTALL_DIR)"
}

step_helper() {
	if ensure_berth_link "$INSTALL_DIR"; then
		ui_ok "Added the 'berth' command"
	else
		ui_warn "The 'berth' command was not added; use $INSTALL_DIR/berth.sh"
	fi
}

# wait_for_setup: until first-run setup has created the organization the node joins. It waits only at a terminal, and only
# while the owner account does not exist; Ctrl-C stops the waiting, not the install.
wait_for_setup() {
	local waited=0 line interrupted=0
	line="$(local_node_status || true)"
	[ "${line%% *}" = setup ] || return 0
	[ -n "$UI_IN" ] || return 1
	SETUP_URL="$(compose exec -T control-plane wcws setup-token 2>>"$UI_LOG" || true)"
	ui_info "${C_BOLD}Create the owner account with this one-time link:${C_RESET}"
	printf '\n    %s%s%s\n\n' "$C_ACCENT" "$SETUP_URL" "$C_RESET"
	ui_info "This server's node joins the owner's organization, so the install goes on once the account exists."
	ui_dim "Waiting up to 15 minutes. Ctrl-C stops the waiting; finish later with: sudo berth apps enable"
	trap 'interrupted=1' INT
	while [ "$waited" -lt 900 ] && [ "$interrupted" = 0 ]; do
		line="$(local_node_status || true)"
		if [ "${line%% *}" != setup ]; then
			trap - INT
			return 0
		fi
		sleep 3
		waited=$((waited + 3))
	done
	trap - INT
	return 1
}

# step_local_apps: the node agent of this server, from the verified agent package of this release, enrolled with a single-use
# token the control plane makes for it. APPS_STATE ends empty (done), setup (waiting for the owner account) or failed.
step_local_apps() {
	local work="$INSTALL_DIR/agent-package" rc=0
	[ "$APPS" = 1 ] || return 0
	ui_section "Apps on this server"
	if [ ! -f "$(agent_data_dir)/agent/agent.json" ] && ! wait_for_setup; then
		APPS_STATE=setup
		ui_warn "The owner account does not exist yet, so the node of this server cannot join. Create it, then run: sudo berth apps enable"
		return 0
	fi
	if [ "$({ tr -d '[:space:]' <"$(agent_prefix)/VERSION"; } 2>/dev/null || true)" = "$VERSION" ] && [ -f "$(agent_data_dir)/agent/agent.json" ]; then
		ui_ok "The node agent $VERSION is already installed"
		ensure_local_agent_builds || ui_warn "Image builds could not be turned on for the node agent. Set enableBuild to true in $(agent_data_dir)/agent/agent.json and restart wcws-agent"
	else
		if ! ui_run "Downloading and verifying the node agent $VERSION" fetch_agent_package "$work"; then
			APPS_STATE=failed
			ui_warn "The node agent package could not be fetched and verified. After fixing the cause run: sudo berth apps enable"
			return 0
		fi
		ui_run "Installing the node agent and joining this server" install_local_agent "$work/$(agent_package_top)" || rc=$?
		rm -rf "$work"
		if [ "$rc" = 10 ]; then
			APPS_STATE=failed
			ui_warn "A node named $NODE_NAME already exists in the control plane, but this machine has no identity for it. Delete or revoke it in Servers, or choose another name with --node-name, then run: sudo berth apps enable"
			return 0
		elif [ "$rc" != 0 ]; then
			APPS_STATE=failed
			ui_warn "The node agent could not be installed (details in $UI_LOG). After fixing the cause run: sudo berth apps enable"
			return 0
		fi
	fi
	if ui_run "Waiting for the node to come online and its edge to be ready" wait_local_node_ready 150; then
		APPS_STATE=""
	else
		APPS_STATE=failed
		ui_warn "The node did not become ready in time. Check: sudo berth apps status, and journalctl -u wcws-agent -n 50"
	fi
}

step_finish() {
	local setup_url="" shown_url
	# The link was already shown while waiting for the owner account, and that account exists now.
	[ -n "$SETUP_URL" ] || setup_url="$(compose exec -T control-plane wcws setup-token 2>>"$UI_LOG" || true)"
	shown_url="https://$DOMAIN"
	[ "$HTTPS_PORT" = 443 ] || shown_url="$shown_url:$HTTPS_PORT"
	local -a box=("Web UI     $shown_url")
	[ "$APPS" != 1 ] || box+=("Apps       this server runs your apps too: node $NODE_NAME (single-server mode)")
	box+=("Data       Docker volumes wcws-control_pgdata and wcws-control_data" "Backups    $INSTALL_DIR/backups"
		"Settings   $ENV_FILE (mode 600, never share it)" "Log        $UI_LOG")
	if [ "$APPS" = 1 ]; then
		box+=("Commands   berth status | update | backup | logs | apps | uninstall")
	else
		box+=("Commands   berth status | update | backup | logs | uninstall")
	fi
	ui_box "$PRODUCT $VERSION is running" "${box[@]}"
	printf '\n'
	if [ -n "$setup_url" ]; then
		ui_info "${C_BOLD}Create the owner account with this one-time link:${C_RESET}"
		printf '\n    %s%s%s\n\n' "$C_ACCENT" "$setup_url" "$C_RESET"
	else
		ui_info "Setup was already completed. Sign in at $shown_url"
	fi
	ui_info "${C_BOLD}Next${C_RESET}"
	if [ "$APPS" = 1 ] && [ -z "$APPS_STATE" ]; then
		ui_info "  1. Sign in at $shown_url and deploy: your apps run on this server (the node $NODE_NAME), nothing else to set up."
		ui_info "     If the page does not load yet, wait a minute: Let's Encrypt is issuing the certificate for $DOMAIN."
	else
		ui_info "  1. Open the link above and create the owner account. If the page does not load yet, wait a minute:"
		ui_info "     Let's Encrypt is issuing the certificate for $DOMAIN (it must point at this server, ports 80 and 443 open)."
		[ "$APPS" != 1 ] || ui_info "     Then run: sudo berth apps enable  (it joins this server as the node $NODE_NAME, so you can deploy to it)."
	fi
	ui_info "  2. Back up the master key now: sudo berth backup  (losing it makes every stored secret unrecoverable)."
	if [ "$APPS" = 1 ]; then
		ui_info "  3. Optional: add more servers later (Servers > Add server)."
	elif [ -n "${BERTH_GET_URL:-}" ]; then
		ui_info "  3. Add a server: Servers > Add server in the UI, then on that machine run:"
		ui_info "     curl -fsSL $BERTH_GET_URL/agent | sudo sh"
	else
		ui_info "  3. Add a server: Servers > Add server in the UI, then run the Berth agent installer on that machine."
	fi
	ui_dim "$UPDATER_LINE"
	printf '\n'
}

main() {
	ui_init
	ui_banner "$PRODUCT" "control plane installer $VERSION"
	ui_ok "Package checksums verified"
	step_license
	step_inputs
	step_preflight
	step_apps
	step_plan
	step_docker
	step_firewall
	step_install
	step_updater
	step_helper
	step_local_apps
	step_finish
	[ "$APPS_STATE" != failed ]
}

main
