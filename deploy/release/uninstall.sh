#!/usr/bin/env bash
# Remove Berth from this server. Normally run as `berth uninstall`.
#
#   berth uninstall [--purge] [--yes]
#
# Without --purge: stops and removes the containers, the update units and the helper commands. Your data stays: the
# Docker volumes (database, master key, certificates) and <install dir> with .env, backups and the licence record, so
# installing again picks up where you left off. With --purge it also deletes those volumes and the install directory,
# backups included, after you type the domain name to confirm (--yes skips that question, for scripts).
set -euo pipefail
umask 077

PRODUCT="Berth"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SRC/lib.sh"
UI_LOG=/dev/null
# shellcheck source=../../scripts/installer/ui.sh
. "$SRC/ui.sh"
UI_PRODUCT="$PRODUCT"
INSTALL_DIR="$SRC"
ENV_FILE="$INSTALL_DIR/.env"

PURGE=0
while [ $# -gt 0 ]; do
	case "$1" in
	--purge) PURGE=1 ;;
	--yes | -y) UI_YES=1 ;;
	--plain) UI_PLAIN=1 ;;
	-h | --help)
		sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
	shift
done

[ -f "$ENV_FILE" ] || die "no installation found in $INSTALL_DIR"
[ "$(id -u)" = 0 ] || die "run as root: sudo berth uninstall"
ui_init
DOMAIN="$(env_get "$ENV_FILE" WCWS_DOMAIN)"
ui_banner "$PRODUCT uninstall" "$DOMAIN"
if single_server_on && [ "$PURGE" != 1 ]; then
	ui_die "This server also runs your apps (single-server mode)" \
		"Switch that off first: sudo berth apps disable   (add --force if services still run on it)" \
		"Or remove everything, the node agent included, with: sudo berth uninstall --purge"
fi
if [ "$PURGE" = 1 ]; then
	ui_warn "--purge deletes the database, the master key, certificates and $INSTALL_DIR (backups included)."
	ui_info "Without the master key and a backup, nothing stored in $PRODUCT can be recovered."
	if [ "$UI_YES" != 1 ]; then
		[ -n "$UI_IN" ] || ui_die "No terminal to confirm on" "Run it from a terminal, or add --yes."
		typed=""
		printf '  Type the domain (%s) to confirm: ' "$DOMAIN" >&2
		ui_read typed 0 || ui_die "Cancelled"
		[ "$typed" = "$DOMAIN" ] || ui_die "That is not the domain; nothing was removed"
	fi
else
	ui_confirm "Stop and remove $PRODUCT? Your data stays on this server." y || ui_die "Cancelled; nothing was removed"
fi

if [ "$PURGE" = 1 ]; then
	ui_run "Removing containers and volumes" compose down --volumes --remove-orphans || ui_die "docker compose down failed"
else
	ui_run "Removing containers" compose down --remove-orphans || ui_die "docker compose down failed"
fi

if single_server_on && [ -x "$(agent_prefix)/uninstall-agent.sh" ]; then
	ui_run "Removing the node agent of this server" "$(agent_prefix)/uninstall-agent.sh" --purge --prefix "$(agent_prefix)" --data-dir "$(agent_data_dir)" ||
		ui_warn "Could not remove the node agent; run: sudo $(agent_prefix)/uninstall-agent.sh --purge"
fi

if [ -d "${BERTH_SYSTEMD_DIR:-/run/systemd/system}" ]; then
	for unit in wcws-updater.path wcws-updater-auto.timer wcws-updater.service wcws-updater-auto.service; do
		systemctl disable --now "$unit" >/dev/null 2>&1 || true
		rm -f "${BERTH_UNIT_DIR:-/etc/systemd/system}/$unit"
	done
	systemctl daemon-reload || true
	ui_ok "Removed the update units"
fi
rm -f "${BERTH_BIN_DIR:-/usr/local/bin}/wcws-updater"
if [ -L "${BERTH_BIN_DIR:-/usr/local/bin}/berth" ]; then rm -f "${BERTH_BIN_DIR:-/usr/local/bin}/berth"; fi
ui_ok "Removed the helper commands"

if [ "$PURGE" = 1 ]; then
	rm -rf "$INSTALL_DIR"
	ui_ok "Deleted $INSTALL_DIR"
	ui_info "Docker images stay on disk. Free the space with: docker image prune -a"
else
	ui_info "Kept your data: Docker volumes (docker volume ls | grep wcws-control) and $INSTALL_DIR (.env, backups)."
	ui_info "Delete everything with: sudo $INSTALL_DIR/uninstall.sh --purge"
fi
