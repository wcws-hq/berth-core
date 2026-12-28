#!/usr/bin/env bash
# Remove the Berth node agent from this server.
#
#   sudo ./uninstall-agent.sh [--purge] [--prefix DIR] [--data-dir DIR] [--user NAME]
#
# Stops and removes the service and the program files. The data directory (the node's identity) is kept
# unless --purge is given; --purge also removes the service user and /etc/wcws-agent.
# Workloads the agent started keep running: remove them in the UI first, and delete the node there so its
# certificate is revoked. The edge proxy container (wcws-edge-proxy) and its volume are left alone.
set -euo pipefail

PREFIX=/opt/wcws-agent
DATA=/var/lib/wcws-agent
SVC_USER=wcws-agent
PURGE=0

die() {
	printf 'uninstall-agent: %s\n' "$*" >&2
	exit 1
}

while [ $# -gt 0 ]; do
	case "$1" in
	--purge)
		PURGE=1
		shift
		;;
	--prefix | --data-dir | --user)
		[ $# -ge 2 ] || die "$1 needs a value"
		case "$1" in
		--prefix) PREFIX="$2" ;;
		--data-dir) DATA="$2" ;;
		--user) SVC_USER="$2" ;;
		esac
		shift 2
		;;
	-h | --help)
		sed -n '2,10p' "${BASH_SOURCE[0]}"
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
done

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
for path in "$PREFIX" "$DATA"; do
	[[ "$path" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$path" != *..* ]] || die "invalid path '$path'"
	case "$path" in / | /opt | /var | /var/lib | /etc | /usr) die "refusing to remove '$path'" ;; esac
done

if systemctl list-unit-files wcws-agent.service >/dev/null 2>&1; then
	systemctl disable --now wcws-agent.service 2>/dev/null || true
fi
systemctl disable --now wcws-agent-swap.path 2>/dev/null || true
UNIT_DIR="${BERTH_UNIT_DIR:-/etc/systemd/system}"
rm -f "$UNIT_DIR/wcws-agent.service" "$UNIT_DIR/wcws-agent-swap.path" "$UNIT_DIR/wcws-agent-swap.service"
systemctl daemon-reload 2>/dev/null || true
rm -rf -- "$PREFIX"
printf 'Removed the service and %s\n' "$PREFIX"

if [ "$PURGE" = 1 ]; then
	rm -rf -- "$DATA" /etc/wcws-agent
	if id -u "$SVC_USER" >/dev/null 2>&1; then userdel "$SVC_USER" 2>/dev/null || true; fi
	printf 'Purged %s, /etc/wcws-agent and user %s\n' "$DATA" "$SVC_USER"
else
	printf 'Kept %s (the node identity). Use --purge to delete it.\n' "$DATA"
fi
