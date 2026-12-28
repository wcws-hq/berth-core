#!/usr/bin/env bash
# berth: the everyday command for an installed Berth control plane. The installer links it to /usr/local/bin/berth.
#
#   berth status               version, health, containers, update state, licence
#   berth update [check]       look for a signed release and install it (--yes to skip the question,
#                              --accept-license when the licence text changed)
#   berth backup [options]     back up the database and the master key (options of backup-db.sh)
#   berth logs [-f] [service]  recent logs of the stack (control-plane, postgres, traefik); -f follows
#   berth setup-link           print the one-time owner setup link (only while setup is not finished)
#   berth uninstall [--purge]  stop and remove the stack (your data stays unless you pass --purge)
#   berth apps enable|disable|status   run your apps on this server too (single-server mode), switch that off, or look
#                              at it; enable is safe to run again and finishes a half-done setup (--yes, --node-name NAME);
#                              disable refuses while services run on this server (--force, --yes)
#   berth version | help
set -euo pipefail

PRODUCT="Berth"
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
	LINK_DIR="$(cd "$(dirname "$SELF")" && pwd)"
	SELF="$(readlink "$SELF")"
	case "$SELF" in /*) ;; *) SELF="$LINK_DIR/$SELF" ;; esac
done
SRC="$(cd "$(dirname "$SELF")" && pwd)"
CALLED_AS="${BASH_SOURCE[0]}"

# shellcheck source=lib.sh
. "$SRC/lib.sh"
UI_LOG=/dev/null
# shellcheck source=../../scripts/installer/ui.sh
. "$SRC/ui.sh"
UI_PRODUCT="$PRODUCT"
INSTALL_DIR="$SRC"
ENV_FILE="$INSTALL_DIR/.env"

usage() {
	sed -n '2,16p' "$SELF" | sed 's/^# \{0,1\}//'
}

COMMAND="${1:-help}"
[ $# -eq 0 ] || shift
case "$COMMAND" in
help | -h | --help)
	usage
	exit 0
	;;
version | --version)
	printf '%s %s\n' "$PRODUCT" "$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION")"
	exit 0
	;;
esac

[ -f "$ENV_FILE" ] || die "no installation found in $INSTALL_DIR"
if [ "$(id -u)" != 0 ]; then
	if command -v sudo >/dev/null 2>&1; then
		exec sudo -- "$CALLED_AS" "$COMMAND" "$@"
	fi
	die "run as root: sudo berth $COMMAND"
fi

cmd_status() {
	local domain version health="unknown" id licence
	ui_init
	domain="$(env_get "$ENV_FILE" WCWS_DOMAIN)"
	version="$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION")"
	ui_banner "$PRODUCT $version" "$domain"
	id="$(compose ps -q control-plane 2>/dev/null || true)"
	if [ -n "$id" ]; then
		health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo unknown)"
	fi
	case "$health" in
	healthy) ui_check ok "Control plane" "healthy" ;;
	unknown) ui_check fail "Control plane" "not running" "start it with: cd $INSTALL_DIR && docker compose up -d" ;;
	*) ui_check warn "Control plane" "$health" "see: berth logs control-plane" ;;
	esac
	ui_check ok "Web UI" "https://$domain"
	if single_server_on; then
		ui_check ok "Apps" "this server runs your apps too (single-server mode), see: berth apps status"
	fi
	licence="$(license_accepted_version "$INSTALL_DIR")"
	ui_check ok "Licence" "version ${licence:-none} accepted ($(sed -n 's/^accepted_at=//p' "$INSTALL_DIR/license-accepted" 2>/dev/null | head -n 1))"
	printf '\n'
	compose ps || true
	printf '\n'
	"$INSTALL_DIR/wcws-updater.sh" status || true
}

# ------------------------------------------------------------------------------------------------------------ apps

apps_die_list() { # apps_die_list <heading> <lines>
	local line
	printf '  %s\n' "$1" >&2
	while IFS= read -r line; do printf '    - %s\n' "$line" >&2; done <<<"$2"
	exit 1
}

# apps_revert_enable: put the stack back the way it was when switching on did not work out.
apps_revert_enable() {
	env_set "$ENV_FILE" WCWS_SINGLE_SERVER 0
	compose up --detach --remove-orphans || true
}

apps_wait_healthy() { wait_healthy control-plane 120 && wait_healthy traefik 60; }

cmd_apps_status() {
	local line state services name
	ui_init
	ui_banner "$PRODUCT apps" "$(env_get "$ENV_FILE" WCWS_DOMAIN)"
	if ! single_server_on; then
		ui_check ok "Single-server mode" "off: this server runs the control plane only" "turn it on with: sudo berth apps enable"
		return 0
	fi
	name="$(local_node_name)"
	ui_check ok "Single-server mode" "on: this server runs your apps too"
	line="$(local_node_status || true)"
	state="${line%% *}"
	services="${line#* }"
	case "$state" in
	ready) ui_check ok "Node $name" "ready, $services service(s) deployed" ;;
	setup) ui_check warn "Node $name" "waiting for the owner account" "create it first (berth setup-link), then run: sudo berth apps enable" ;;
	missing) ui_check warn "Node $name" "not enrolled yet" "run: sudo berth apps enable" ;;
	"") ui_check warn "Node $name" "unknown (is the control plane running?)" "see: berth status" ;;
	*) ui_check warn "Node $name" "$state, $services service(s)" "see: journalctl -u wcws-agent -n 50" ;;
	esac
	if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet wcws-agent.service; then
		ui_check ok "Node agent" "running (systemctl status wcws-agent)"
	else
		ui_check warn "Node agent" "not running" "start it with: systemctl start wcws-agent"
	fi
	ui_check ok "Proxy" "$SS_PROXY_CONTAINER serves the web UI and your apps"
}

cmd_apps_enable() {
	local fresh=1 problems line state node="" work="$INSTALL_DIR/agent-package" rc=0
	while [ $# -gt 0 ]; do
		case "$1" in
		--yes | -y) UI_YES=1 ;;
		--plain) UI_PLAIN=1 ;;
		--node-name)
			[ $# -ge 2 ] || die "--node-name needs a value"
			node="$2"
			shift
			;;
		*) die "unknown option for berth apps enable: $1" ;;
		esac
		shift
	done
	ui_init
	ui_banner "$PRODUCT apps" "enable single-server mode"
	if single_server_on; then fresh=0; fi
	if [ -n "$node" ] && [ "$fresh" = 1 ]; then BERTH_NODE_NAME="$node"; fi
	node="$(local_node_name)"
	[[ "$node" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "'$node' is not a usable node name (letters, digits, dots, dashes, underscores; use --node-name)"
	problems="$(
		[ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ] || printf '%s\n' "systemd is not running (the node agent is a systemd service)"
		apps_requirements
		apps_conflicts "$fresh"
	)"
	[ -z "$problems" ] || apps_die_list "This server cannot run apps next to the control plane:" "$problems"
	if [ "$fresh" = 1 ]; then
		ui_info "Your apps will run on this server, behind the control plane's own proxy (ports 80 and 443)."
		ui_dim "The web UI restarts for a few seconds. Your data and settings are kept."
		ui_confirm "Switch on single-server mode?" y || ui_die "Cancelled; nothing was changed"
		env_set "$ENV_FILE" WCWS_SINGLE_SERVER 1
		env_set "$ENV_FILE" WCWS_LOCAL_NODE_NAME "$node"
		[ -z "${WCWS_AGENT_DATA_DIR:-}" ] || env_set "$ENV_FILE" WCWS_AGENT_DATA_DIR "$WCWS_AGENT_DATA_DIR"
	fi
	ui_run "Preparing the account and directories for the node agent" prepare_edge_dirs || { [ "$fresh" = 0 ] || apps_revert_enable; ui_die "Could not prepare the directories" "Nothing was switched on."; }
	ui_run "Placing the route file of the web UI" sync_control_route || { [ "$fresh" = 0 ] || apps_revert_enable; ui_die "Could not place the route file" "Nothing was switched on."; }
	ui_run "Validating the configuration" compose config --quiet || { [ "$fresh" = 0 ] || apps_revert_enable; ui_die "docker compose rejected the single-server configuration" "Nothing was switched on."; }
	ui_run "Restarting the proxy (the web UI is back in a few seconds)" compose up --detach --remove-orphans ||
		{ [ "$fresh" = 0 ] || apps_revert_enable; ui_die "docker compose could not start the stack" "Single-server mode was switched off again."; }
	ui_run "Waiting for the control plane and the proxy" apps_wait_healthy ||
		{ [ "$fresh" = 0 ] || apps_revert_enable; ui_die "The stack did not become healthy" "Single-server mode was switched off again; see: berth logs"; }
	line="$(local_node_status || true)"
	state="${line%% *}"
	if [ "$state" = setup ]; then
		ui_warn "Single-server mode is on, but first-run setup is not finished, so this server's node cannot join yet."
		ui_info "Create the owner account (berth setup-link prints the link), then run: sudo berth apps enable"
		return 0
	fi
	if [ ! -f "$(agent_data_dir)/agent/agent.json" ] || [ "$({ tr -d '[:space:]' <"$(agent_prefix)/VERSION"; } 2>/dev/null || true)" != "$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION")" ]; then
		ui_run "Downloading and verifying the node agent" fetch_agent_package "$work" ||
			ui_die "The node agent package could not be fetched and verified" "Fix the cause (see the lines above), then run: sudo berth apps enable"
		ui_run "Installing the node agent and joining this server" install_local_agent "$work/$(agent_package_top)" || rc=$?
		rm -rf "$work"
		if [ "$rc" = 10 ]; then
			ui_die "A node named $node already exists in the control plane, but this machine has no identity for it" "Delete or revoke it in Servers, or pick another name with --node-name, then run: sudo berth apps enable"
		elif [ "$rc" != 0 ]; then
			ui_die "The node agent could not be installed" "See: journalctl -u wcws-agent -n 50"
		fi
	else
		ui_ok "The node agent is already installed"
		ensure_local_agent_builds || ui_warn "Image builds could not be turned on for the node agent. Set enableBuild to true in $(agent_data_dir)/agent/agent.json and restart wcws-agent"
	fi
	ui_run "Waiting for the node to come online and its edge to be ready" wait_local_node_ready 150 ||
		ui_die "The node did not become ready in time" "Check: berth apps status, and journalctl -u wcws-agent -n 50"
	ui_ok "Your apps can run on this server now. Sign in and deploy to the node $node."
}

cmd_apps_disable() {
	local force=0 line services name
	while [ $# -gt 0 ]; do
		case "$1" in
		--force) force=1 ;;
		--yes | -y) UI_YES=1 ;;
		--plain) UI_PLAIN=1 ;;
		*) die "unknown option for berth apps disable: $1" ;;
		esac
		shift
	done
	ui_init
	ui_banner "$PRODUCT apps" "disable single-server mode"
	single_server_on || ui_die "Single-server mode is not on" "Nothing to switch off."
	name="$(local_node_name)"
	line="$(local_node_status || true)"
	services="${line#* }"
	[[ "$services" =~ ^[0-9]+$ ]] || services=0
	if [ "$services" -gt 0 ] && [ "$force" != 1 ]; then
		ui_die "$services service(s) still run on this server's node ($name)" \
			"Move or delete them in the UI first. Or add --force: they keep running as containers but stop being served."
	fi
	ui_warn "This removes the node agent and the node $name, and the proxy goes back to serving the web UI only."
	[ "$services" = 0 ] || ui_warn "--force: $services service(s) will stop being served."
	ui_confirm "Switch off single-server mode?" n || ui_die "Cancelled; nothing was changed"
	env_set "$ENV_FILE" WCWS_SINGLE_SERVER 0
	ui_run "Restarting the proxy for the web UI only" compose up --detach --remove-orphans ||
		{ env_set "$ENV_FILE" WCWS_SINGLE_SERVER 1; compose up --detach --remove-orphans || true; ui_die "docker compose could not start the stack" "Single-server mode is still on."; }
	ui_run "Waiting for the control plane and the proxy" apps_wait_healthy ||
		ui_warn "The stack is not healthy yet; see: berth logs"
	if [ "$force" = 1 ]; then
		ui_run "Revoking the node $name" compose exec -T control-plane wcws remove-local-node --name "$name" --yes || ui_warn "Could not remove the node; remove it in Servers"
	else
		ui_run "Removing the node $name" compose exec -T control-plane wcws remove-local-node --name "$name" || ui_warn "Could not remove the node; remove it in Servers"
	fi
	if [ -x "$(agent_prefix)/uninstall-agent.sh" ]; then
		ui_run "Removing the node agent" "$(agent_prefix)/uninstall-agent.sh" --purge --prefix "$(agent_prefix)" --data-dir "$(agent_data_dir)" ||
			ui_warn "Could not remove the node agent; run: sudo $(agent_prefix)/uninstall-agent.sh --purge"
	fi
	docker network rm wcws-edge >/dev/null 2>&1 || true
	ui_ok "Single-server mode is off. Add app servers any time with Servers > Add server."
}

cmd_apps() {
	local sub="${1:-}"
	[ $# -eq 0 ] || shift
	case "$sub" in
	enable) cmd_apps_enable "$@" ;;
	disable) cmd_apps_disable "$@" ;;
	status) cmd_apps_status ;;
	*) die "usage: berth apps enable|disable|status" ;;
	esac
}

case "$COMMAND" in
status) cmd_status ;;
update)
	args=()
	for a in "$@"; do
		if [ "$a" = --accept-license ]; then export BERTH_ACCEPT_LICENSE=1; else args+=("$a"); fi
	done
	if [ "${args[0]:-}" = check ]; then
		exec "$INSTALL_DIR/wcws-updater.sh" check
	fi
	exec "$INSTALL_DIR/wcws-updater.sh" apply ${args[@]+"${args[@]}"}
	;;
backup) exec "$INSTALL_DIR/backup-db.sh" "$@" ;;
logs) compose logs --no-color --tail 200 "$@" ;;
setup-link) compose exec -T control-plane wcws setup-token ;;
apps) cmd_apps "$@" ;;
uninstall) exec "$INSTALL_DIR/uninstall.sh" "$@" ;;
*)
	usage >&2
	die "unknown command: $COMMAND"
	;;
esac
