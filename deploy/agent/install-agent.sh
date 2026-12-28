#!/usr/bin/env bash
# Berth node installer. Normally started by the bootstrap (curl -fsSL https://get.<domain>/agent | sudo sh), but you can
# also run it from the extracted package as root:
#
#   sudo ./install-agent.sh [--runtime docker|kubernetes] [--yes] [--accept-license]
#
# Options:
#   --runtime docker|kubernetes   default docker (asked when there is a terminal)
#   --kubeconfig PATH             kubernetes: kubeconfig for the agent (copied to /etc/wcws-agent/kubeconfig, mode 600)
#   --context NAME                kubernetes: kubeconfig context
#   --enable-build                docker: allow this node to build images from git (needs git on the host)
#   --prefix DIR                  default /opt/wcws-agent
#   --data-dir DIR                default /var/lib/wcws-agent
#   --user NAME                   default wcws-agent
#   --external-edge NAME          docker: use the container NAME as the edge proxy instead of starting one (single-server
#                                 installs: the control plane's Traefik); WCWS_EDGE_BIND is then not set
#   --no-start                    install and enroll, do not start the service
#   --accept-license              accept the licence (LICENSE) without the prompt; needed when there is no terminal
#   --yes, -y                     do not ask for confirmation of the plan
#   --plain                       no colour, no animation, ASCII only (automatic when output is not a terminal)
#
# The join token (Servers > Add server in the control plane) comes from BERTH_JOIN_TOKEN (or WCWS_JOIN_TOKEN), or is asked
# for with hidden input. It is never put on a command line. Re-running upgrades the program files and keeps an existing
# enrollment. Every command's output is kept in <prefix>/logs/install-<time>.log.
set -euo pipefail
umask 022

PRODUCT="Berth" # the product name shown by this installer; the one place to change it

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME=""
KUBECONFIG_SRC=""
KUBE_CONTEXT=""
ENABLE_BUILD=0
EXTERNAL_EDGE=""
PREFIX=/opt/wcws-agent
DATA=/var/lib/wcws-agent
SVC_USER=wcws-agent
START=1
CONF_DIR=/etc/wcws-agent
UNIT_DIR="${BERTH_UNIT_DIR:-/etc/systemd/system}"
ACCEPT_LICENSE=0
UI_YES=0
UI_PLAIN=0
FAILS=0
WARNS=0
LICENSE_TO_RECORD=0

argerr() {
	printf 'install-agent: %s\n' "$*" >&2
	exit 1
}

while [ $# -gt 0 ]; do
	case "$1" in
	--runtime | --kubeconfig | --context | --prefix | --data-dir | --user | --external-edge)
		[ $# -ge 2 ] || argerr "$1 needs a value"
		case "$1" in
		--runtime) RUNTIME="$2" ;;
		--kubeconfig) KUBECONFIG_SRC="$2" ;;
		--context) KUBE_CONTEXT="$2" ;;
		--prefix) PREFIX="$2" ;;
		--data-dir) DATA="$2" ;;
		--user) SVC_USER="$2" ;;
		--external-edge) EXTERNAL_EDGE="$2" ;;
		esac
		shift 2
		;;
	--enable-build)
		ENABLE_BUILD=1
		shift
		;;
	--no-start)
		START=0
		shift
		;;
	--accept-license)
		ACCEPT_LICENSE=1
		shift
		;;
	--yes | -y)
		UI_YES=1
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
		sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) argerr "unknown option: $1 (see --help)" ;;
	esac
done

command -v sha256sum >/dev/null 2>&1 || argerr "sha256sum is required"
(cd "$SRC" && sha256sum --check --quiet SHA256SUMS) || argerr "checksum mismatch: the package is damaged or modified; download it again"
# shellcheck source=../release/verify.sh
. "$SRC/verify.sh"
# shellcheck source=../../scripts/installer/ui.sh
. "$SRC/ui.sh"
UI_PRODUCT="$PRODUCT"

VERSION="$(tr -d '[:space:]' <"$SRC/VERSION")"
PKG_ARCH="$(tr -d '[:space:]' <"$SRC/ARCH")"
JOIN_TOKEN="${BERTH_JOIN_TOKEN:-${WCWS_JOIN_TOKEN:-}}"
unset BERTH_JOIN_TOKEN WCWS_JOIN_TOKEN

pf() { # pf <ok|warn|fail|skip> <label> <value> [hint]
	case "$1" in warn) WARNS=$((WARNS + 1)) ;; fail) FAILS=$((FAILS + 1)) ;; esac
	ui_check "$@"
}

# ----------------------------------------------------------------------------------------------------- licence

step_license() {
	local new accepted when reply="" saved_yes
	new="$(license_version "$SRC/LICENSE")"
	[ -n "$new" ] || ui_die "This package has no Licence-Version in its LICENSE file"
	accepted="$(license_accepted_version "$PREFIX")"
	ui_section "Licence"
	if [ "$accepted" = "$new" ]; then
		when="$(sed -n 's/^accepted_at=//p' "$PREFIX/license-accepted" | head -n 1)"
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

# --------------------------------------------------------------------------------------------------- choices

valid_runtime() { [ "$1" = docker ] || [ "$1" = kubernetes ]; }
valid_token() { [ "${#1}" -ge 16 ] && [[ "$1" != *[[:space:]]* ]]; }

step_choices() {
	ui_section "Setup"
	if [ -z "$RUNTIME" ]; then
		if [ -f "$DATA/agent/agent.json" ] || [ -z "$UI_IN" ]; then
			RUNTIME=docker
		else
			ui_ask RUNTIME "Runtime on this server (docker or kubernetes)" docker valid_runtime "docker or kubernetes" || RUNTIME=docker
		fi
	fi
	valid_runtime "$RUNTIME" || ui_die "--runtime must be docker or kubernetes"
	if [ "$RUNTIME" = kubernetes ] && [ -z "$KUBECONFIG_SRC" ] && [ -n "$UI_IN" ]; then
		ui_ask KUBECONFIG_SRC "Path of the agent's kubeconfig file" "" test_file "an existing file" ||
			ui_die "--runtime kubernetes needs --kubeconfig PATH"
	fi
	ui_ok "Runtime: $RUNTIME"
}
test_file() { [ -f "$1" ]; }

step_token() {
	if [ -f "$DATA/agent/agent.json" ]; then
		ui_ok "Already enrolled ($DATA/agent/agent.json): keeping the existing identity"
		return 0
	fi
	if [ -z "$JOIN_TOKEN" ]; then
		ui_dim "In the control plane: Servers > Add server, copy the join token (single use, valid for 15 minutes)."
		ui_secret JOIN_TOKEN "Join token" || ui_die "No join token" "Set BERTH_JOIN_TOKEN, for example: sudo BERTH_JOIN_TOKEN=... sh ..."
	fi
	valid_token "$JOIN_TOKEN" || ui_die "That does not look like a join token" "Copy the whole token from Servers > Add server."
	ui_ok "Join token received (${#JOIN_TOKEN} characters, not shown)"
}

# --------------------------------------------------------------------------------------------------- preflight

os_field() { # os_field <NAME>: a variable from os-release, empty when unknown
	# shellcheck disable=SC1090
	( . "${BERTH_OS_RELEASE_FILE:-/etc/os-release}" 2>/dev/null && eval "printf '%s' \"\${$1:-}\"") || true
}

step_preflight() {
	local cpu path missing osv
	ui_section "Checking this server"
	if [ "$(uname -s)" != Linux ]; then
		pf fail "System" "$(uname -s)" "$PRODUCT nodes run on Linux servers only."
	else
		osv="$(os_field PRETTY_NAME)"
		pf ok "System" "${osv:-Linux} ($(uname -m))"
	fi
	case "$(uname -m)" in
	x86_64 | amd64) cpu=amd64 ;;
	aarch64 | arm64) cpu=arm64 ;;
	*) cpu="$(uname -m)" ;;
	esac
	if [ "$cpu" = "$PKG_ARCH" ]; then
		pf ok "CPU" "$cpu, matches this package"
	else
		pf fail "CPU" "this server is $cpu, this package is built for $PKG_ARCH" "Download the $cpu package instead (the bootstrap picks it for you)."
	fi
	if [ "$(id -u)" = 0 ]; then pf ok "Privileges" "root"; else pf fail "Privileges" "not root" "Run it with sudo."; fi
	if command -v systemctl >/dev/null 2>&1; then pf ok "systemd" "present"; else pf fail "systemd" "missing" "The agent runs as a systemd service."; fi
	if command -v setpriv >/dev/null 2>&1; then pf ok "setpriv" "present"; else pf fail "setpriv" "missing" "Install util-linux."; fi
	for path in "$PREFIX" "$DATA"; do
		if ! { [[ "$path" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$path" != *..* ]]; }; then
			pf fail "Path" "invalid '$path'" "Absolute, letters digits . _ - / only, no '..'."
		else
			case "$path" in / | /opt | /var | /var/lib | /etc | /usr | /bin | /sbin | /lib | /boot | /home | /root) pf fail "Path" "refusing to install into '$path'" ;; esac
		fi
	done
	[[ "$SVC_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || pf fail "User" "invalid name '$SVC_USER'"
	[ -z "$KUBE_CONTEXT" ] || [[ "$KUBE_CONTEXT" =~ ^[A-Za-z0-9._:@/-]+$ ]] || pf fail "Context" "invalid --context"
	if [ -n "$EXTERNAL_EDGE" ]; then
		[ "$RUNTIME" = docker ] || pf fail "Edge proxy" "--external-edge only applies to the docker runtime"
		[[ "$EXTERNAL_EDGE" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || pf fail "Edge proxy" "invalid container name '$EXTERNAL_EDGE'"
	fi
	if [ "$RUNTIME" = kubernetes ]; then
		if [ -z "$KUBECONFIG_SRC" ]; then
			pf fail "Kubeconfig" "missing" "--runtime kubernetes needs --kubeconfig PATH (a kubeconfig for the agent's ServiceAccount)."
		elif [ ! -f "$KUBECONFIG_SRC" ]; then
			pf fail "Kubeconfig" "no such file: $KUBECONFIG_SRC"
		else
			pf ok "Kubeconfig" "$KUBECONFIG_SRC"
		fi
		[ "$ENABLE_BUILD" = 0 ] || pf fail "Builds" "--enable-build only applies to the docker runtime"
	else
		[ -z "$KUBECONFIG_SRC" ] && [ -z "$KUBE_CONTEXT" ] || pf fail "Kubeconfig" "--kubeconfig and --context only apply to --runtime kubernetes"
		if ! command -v docker >/dev/null 2>&1; then
			pf fail "Docker" "not installed" "Install Docker Engine (https://docs.docker.com/engine/install/), then run this again."
		elif ! getent group docker >/dev/null 2>&1; then
			pf fail "Docker" "installed, but the docker group does not exist" "Install Docker Engine first."
		elif ! docker info >/dev/null 2>&1; then
			pf fail "Docker" "installed, but the daemon is not running" "Start it with: systemctl enable --now docker"
		else
			pf ok "Docker" "$(docker --version | sed 's/,.*//')"
		fi
		if [ "$ENABLE_BUILD" = 1 ]; then
			if command -v git >/dev/null 2>&1; then pf ok "git" "present (builds from git enabled)"; else pf fail "git" "missing" "--enable-build needs git on this host."; fi
		fi
	fi
	if missing="$(verify_requirements 2>/dev/null)"; then
		pf ok "Self-update" "OpenSSL 3, jq and tar present"
	else
		pf warn "Self-update" "off: $(printf '%s' "$missing" | tr '\n' ';')" "Install jq and OpenSSL 3 (apt-get install jq openssl) and run again to enable updating this agent from the control plane."
	fi
	if [ "$FAILS" -gt 0 ]; then
		ui_die "$FAILS check(s) failed, nothing was changed" "Fix the lines marked $G_FAIL above and run the installer again."
	fi
}

step_plan() {
	local -a lines=()
	if [ -f "$DATA/agent/agent.json" ]; then
		lines+=("Upgrade the $PRODUCT agent to $VERSION (keeps the node's identity)")
	else
		lines+=("Install the $PRODUCT agent $VERSION and enroll this server")
	fi
	lines+=("Runtime            $RUNTIME" "Program files       $PREFIX" "Node identity       $DATA" "Service user        $SVC_USER"
		"Systemd service    wcws-agent (starts on boot)")
	[ -z "$EXTERNAL_EDGE" ] || lines+=("Edge proxy         $EXTERNAL_EDGE (the control plane's, none is started here)")
	[ "$START" = 1 ] || lines+=("The service will not be started (--no-start)")
	ui_section "Plan"
	ui_box "Ready to install" "${lines[@]}"
	if [ -z "$UI_IN" ] && [ "$UI_YES" != 1 ]; then
		ui_die "There is no terminal to confirm on" "Run again with --yes to go ahead."
	fi
	ui_confirm "Continue?" y || ui_die "Cancelled, nothing was changed"
}

# ---------------------------------------------------------------------------------------------------- install

run_as_agent() { # run a command as the service user with the same group set as the service
	local groups=""
	if [ "$RUNTIME" = docker ]; then
		groups="$(getent group docker | cut -d: -f3)"
	fi
	if [ -n "$groups" ]; then
		env HOME="$DATA" setpriv --reuid "$SVC_USER" --regid "$SVC_USER" --groups "$groups" --no-new-privs -- "$@"
	else
		env HOME="$DATA" setpriv --reuid "$SVC_USER" --regid "$SVC_USER" --clear-groups --no-new-privs -- "$@"
	fi
}

install_files() {
	rm -rf "$PREFIX/node" "$PREFIX/app"
	install -d -m 0755 "$PREFIX/node/bin" "$PREFIX/app"
	install -m 0755 "$SRC/node/bin/node" "$PREFIX/node/bin/node"
	install -m 0644 "$SRC/node/LICENSE" "$PREFIX/node/LICENSE"
	install -m 0644 "$SRC/app/main.mjs" "$PREFIX/app/main.mjs"
	# -P keeps pnpm's relative symlinks (node_modules/<pkg> -> .pnpm/...); resolving them would break sibling lookups.
	cp -RP "$SRC/app/node_modules" "$PREFIX/app/node_modules"
	local file
	for file in VERSION ARCH LICENSE NOTICE THIRD_PARTY_NOTICES.md release-public-key.pem verify.sh ui.sh; do
		install -m 0644 "$SRC/$file" "$PREFIX/$file"
	done
	# The update path: the pinned release key and the root-owned swap helper (the agent cannot modify any of these).
	install -m 0755 "$SRC/wcws-agent-swap.sh" "$PREFIX/wcws-agent-swap.sh"
	install -m 0755 "$SRC/uninstall-agent.sh" "$PREFIX/uninstall-agent.sh"
	install -d -m 0755 "$CONF_DIR/release-keys"
	printf '#!/bin/sh\nexec "%s/node/bin/node" "%s/app/main.mjs" "$@"\n' "$PREFIX" "$PREFIX" >"$PREFIX/bin/wcws-agent"
	chmod 0755 "$PREFIX/bin/wcws-agent"
	"$PREFIX/node/bin/node" "$PREFIX/app/main.mjs" --help >/dev/null
}

enroll_agent() {
	local -a args=(enroll --runtime "$RUNTIME" --data-dir "$DATA")
	[ -z "$KUBECONFIG_PATH" ] || args+=(--kubeconfig "$KUBECONFIG_PATH")
	[ -z "$KUBE_CONTEXT" ] || args+=(--context "$KUBE_CONTEXT")
	[ "$ENABLE_BUILD" = 0 ] || args+=(--enable-build)
	WCWS_JOIN_TOKEN="$JOIN_TOKEN" run_as_agent "$PREFIX/node/bin/node" "$PREFIX/app/main.mjs" "${args[@]}"
}

write_units() {
	local unit_text unit swap_text
	unit_text="$(cat "$SRC/wcws-agent.service")"
	unit_text="${unit_text//@USER@/$SVC_USER}"
	unit_text="${unit_text//@DATA@/$DATA}"
	unit_text="${unit_text//@PREFIX@/$PREFIX}"
	if [ "$RUNTIME" = kubernetes ]; then
		unit_text="$(printf '%s\n' "$unit_text" | grep -v '^SupplementaryGroups=docker$')"
	fi
	if [ -n "$EXTERNAL_EDGE" ]; then
		# The comment and the setting that make the agent start its own proxy are replaced by the one that names the proxy it uses.
		unit_text="$(printf '%s\n' "$unit_text" | awk -v proxy="$EXTERNAL_EDGE" '
			/^# The edge proxy must listen on the server/ { print "# Single-server install: the control plane runs the proxy that serves the apps, so this agent starts none and"; print "# publishes no ports. It uses the container named here."; next }
			/^Environment=WCWS_EDGE_BIND=0\.0\.0\.0$/ { print "Environment=WCWS_EDGE_EXTERNAL_CONTAINER=" proxy; next }
			{ print }')"
	fi
	if [ "$SELF_UPDATE" = 0 ]; then
		unit_text="$(printf '%s\n' "$unit_text" | grep -v '^Environment=WCWS_AGENT_SELF_UPDATE=1$')"
	fi
	printf '%s\n' "$unit_text" >"$UNIT_DIR/wcws-agent.service"
	chmod 0644 "$UNIT_DIR/wcws-agent.service"
	if [ "$SELF_UPDATE" = 1 ]; then
		for unit in wcws-agent-swap.path wcws-agent-swap.service; do
			swap_text="$(cat "$SRC/$unit")"
			swap_text="${swap_text//@USER@/$SVC_USER}"
			swap_text="${swap_text//@DATA@/$DATA}"
			swap_text="${swap_text//@PREFIX@/$PREFIX}"
			printf '%s\n' "$swap_text" >"$UNIT_DIR/$unit"
			chmod 0644 "$UNIT_DIR/$unit"
		done
	fi
	systemctl daemon-reload
	systemctl enable wcws-agent.service
	if [ "$SELF_UPDATE" = 1 ]; then
		systemctl enable --now wcws-agent-swap.path
	else
		systemctl disable --now wcws-agent-swap.path 2>/dev/null || true
	fi
}

start_agent() {
	systemctl restart wcws-agent.service
	sleep 3
	systemctl is-active --quiet wcws-agent.service || {
		journalctl -u wcws-agent -n 30 --no-pager 2>&1 || true
		return 1
	}
}

# The scale-to-zero waker listens on the edge network's gateway address, which is the host itself. ufw drops traffic
# from a Docker bridge to the host by default, so without this rule a sleeping service never wakes (the proxy waits
# 30 seconds and answers 504). The rule covers only Docker's private address pools and only this one port; the
# waker is bound to a bridge address, so the internet cannot reach it either way.
open_waker_firewall() {
	local range
	command -v ufw >/dev/null 2>&1 || return 0
	ufw status 2>/dev/null | grep -q "^Status: active" || return 0
	for range in 172.16.0.0/12 192.168.0.0/16; do
		ufw allow from "$range" to any port 18099 proto tcp comment "Berth waker" >/dev/null || return 1
	done
}

step_install() {
	local was_active=0
	ui_section "Installing"
	install -d -m 0755 "$PREFIX" "$PREFIX/bin"
	ui_log_set "$PREFIX/logs/install-$(date -u +%Y%m%dT%H%M%SZ).log"
	if [ "$LICENSE_TO_RECORD" = 1 ]; then
		license_record "$PREFIX" "$SRC/LICENSE"
		ui_ok "Recorded licence acceptance (version $(license_version "$SRC/LICENSE")) in $PREFIX/license-accepted"
	fi
	if ! id -u "$SVC_USER" >/dev/null 2>&1; then
		ui_run "Creating the system user $SVC_USER" useradd --system --user-group --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin "$SVC_USER" ||
			ui_die "Could not create the user $SVC_USER"
	fi
	if systemctl is-active --quiet wcws-agent.service; then
		was_active=1
		ui_run "Stopping the running agent for the upgrade" systemctl stop wcws-agent.service || ui_die "Could not stop the agent"
	fi
	ui_run "Installing the agent $VERSION into $PREFIX" install_files || ui_die "Could not install the program files" "The installed agent does not start; see the log."
	# 0750 is deliberate and enough for the edge proxy (uid 65532, not in this group): it only sees bind mounts of
	# $DATA/traefik/dynamic and $DATA/edge-access, which the container engine resolves as root, so it never walks
	# through $DATA. The agent opens up exactly those two directories itself (see the unit's UMask comment); the
	# agent identity, backup staging and everything else stay unreadable to other users.
	install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA"
	KUBECONFIG_PATH=""
	if [ "$RUNTIME" = kubernetes ] && [ -n "$KUBECONFIG_SRC" ]; then
		install -d -m 0755 "$CONF_DIR"
		install -m 0600 -o "$SVC_USER" -g "$SVC_USER" "$KUBECONFIG_SRC" "$CONF_DIR/kubeconfig"
		KUBECONFIG_PATH="$CONF_DIR/kubeconfig"
	fi
	if [ -f "$DATA/agent/agent.json" ]; then
		ui_ok "Kept the existing node identity"
	else
		ui_run "Enrolling with the control plane" enroll_agent ||
			ui_die "Enrollment failed" "Join tokens are single use and expire after 15 minutes; create a new one in Servers > Add server."
		JOIN_TOKEN=""
	fi
	SELF_UPDATE=0
	if verify_requirements >/dev/null 2>&1; then SELF_UPDATE=1; fi
	ui_run "Installing the systemd service" write_units || ui_die "Could not install the systemd service"
	if [ "$RUNTIME" = docker ]; then
		ui_run "Allowing the edge proxy to reach the waker (ufw)" open_waker_firewall || ui_warn "Could not add the ufw rule for the waker; services that sleep will not wake. See the requirements guide."
	fi
	if [ "$START" = 1 ] || [ "$was_active" = 1 ]; then
		ui_run "Starting the agent" start_agent || ui_die "The agent did not stay up" "Details: journalctl -u wcws-agent -n 50"
	fi
}

step_finish() {
	ui_box "$PRODUCT agent $VERSION is installed" \
		"Runtime    $RUNTIME" \
		"Programs   $PREFIX" \
		"Identity   $DATA (certificate valid for 365 days)" \
		"Log        $UI_LOG" \
		"Service    systemctl status wcws-agent"
	printf '\n'
	ui_info "${C_BOLD}Next${C_RESET}"
	ui_info "  1. The node shows as online in the control plane within a few seconds (Servers)."
	ui_info "  2. Logs: journalctl -u wcws-agent -f"
	ui_info "  3. Status: sudo -u $SVC_USER $PREFIX/bin/wcws-agent status --data-dir $DATA"
	ui_dim "Remove this node with: sudo $PREFIX/uninstall-agent.sh [--purge], and delete it in the UI too."
	printf '\n'
}

main() {
	ui_init
	ui_banner "$PRODUCT" "node installer $VERSION"
	ui_ok "Package checksums verified"
	step_license
	step_choices
	step_preflight
	step_token
	step_plan
	step_install
	step_finish
}

main
