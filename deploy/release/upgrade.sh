#!/usr/bin/env bash
# Upgrade an installed Berth to the release in this directory.
#
#   ./upgrade.sh [--dir /opt/wcws-control] [--auto-rollback] [--accept-license]
#
# Order: verify checksums, back up the database, save the current configuration under <dir>/rollback/,
# load the new images, start the new version, wait until it is healthy. Nothing is deleted. Database
# migrations only move forward: to go back, restore the backup this script took (docs/OPERATIONS.md).
# --auto-rollback (used by wcws-updater) puts the previous compose file and images back by itself when the new
# version does not become healthy, instead of only printing how. When the licence text of the new release has another
# Licence-Version than the one accepted at install time, the upgrade stops until you accept it (--accept-license, the
# prompt on a terminal, or BERTH_ACCEPT_LICENSE=1; `sudo berth update --accept-license`).
set -euo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Verify the release before running anything else from it. (This script is already loaded; every other
# file, lib.sh included, is checked here first.) The checksums catch damage in transit; to catch tampering,
# compare the archive's own .sha256 file, obtained over a channel you trust, before extracting it.
# (wcws-updater verifies the Ed25519 signature of the release manifest and the SHA-256 of the whole archive.)
if command -v sha256sum >/dev/null 2>&1; then
	CHECK=(sha256sum --check --quiet SHA256SUMS)
elif command -v shasum >/dev/null 2>&1; then
	CHECK=(shasum -a 256 --check --quiet SHA256SUMS)
else
	echo "error: sha256sum or shasum is required" >&2
	exit 1
fi
echo "==> Verifying release checksums"
(cd "$SRC" && "${CHECK[@]}") || {
	echo "error: checksum mismatch: the release is damaged or has been modified; copy it again" >&2
	exit 1
}

# shellcheck source=lib.sh
. "$SRC/lib.sh"

INSTALL_DIR="${WCWS_INSTALL_DIR:-/opt/wcws-control}"
AUTO_ROLLBACK=0
ACCEPT_LICENSE="${BERTH_ACCEPT_LICENSE:-0}"
while [ $# -gt 0 ]; do
	case "$1" in
	--dir)
		[ $# -ge 2 ] || die "--dir needs a value"
		INSTALL_DIR="$2"
		shift 2
		;;
	--auto-rollback)
		AUTO_ROLLBACK=1
		shift
		;;
	--accept-license)
		ACCEPT_LICENSE=1
		shift
		;;
	-h | --help)
		sed -n '2,14p' "${BASH_SOURCE[0]}"
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
done

require_docker
ENV_FILE="$INSTALL_DIR/.env"
[ -f "$ENV_FILE" ] || die "no installation in $INSTALL_DIR; run install.sh first (or pass --dir)"

NEW_VERSION="$(tr -d '[:space:]' <"$SRC/VERSION")"
OLD_VERSION="$(env_get "$ENV_FILE" WCWS_VERSION)"
[ -n "$NEW_VERSION" ] || die "VERSION is empty"

if [ "$NEW_VERSION" = "$OLD_VERSION" ] && wait_healthy control-plane 5; then
	say "Already running $NEW_VERSION and healthy; nothing to do"
	report_status healthy "Already running $NEW_VERSION"
	exit 0
fi

NEW_LICENSE="$(license_version "$SRC/LICENSE")"
[ -n "$NEW_LICENSE" ] || die "the release has no Licence-Version in its LICENSE file"
ACCEPTED_LICENSE="$(license_accepted_version "$INSTALL_DIR")"
if [ "$ACCEPTED_LICENSE" != "$NEW_LICENSE" ]; then
	say "This release has licence version $NEW_LICENSE (you accepted ${ACCEPTED_LICENSE:-none}). Read it in $SRC/LICENSE"
	if [ "$ACCEPT_LICENSE" != 1 ] && [ -t 0 ] && [ -t 1 ]; then
		read -r -p "Do you accept the licence? [y/N] " REPLY
		case "$REPLY" in y | Y | yes | YES | Yes) ACCEPT_LICENSE=1 ;; esac
	fi
	if [ "$ACCEPT_LICENSE" != 1 ]; then
		report_status failed "The licence changed (version $NEW_LICENSE). Review it, then run: sudo BERTH_ACCEPT_LICENSE=1 wcws-updater apply"
		die "the licence changed (version $NEW_LICENSE); read $SRC/LICENSE, then run again with --accept-license (or: sudo BERTH_ACCEPT_LICENSE=1 wcws-updater apply)"
	fi
	license_record "$INSTALL_DIR" "$SRC/LICENSE"
	say "Recorded acceptance of licence version $NEW_LICENSE"
fi

BACKUP_SCRIPT="$INSTALL_DIR/backup-db.sh"
if [ ! -x "$BACKUP_SCRIPT" ]; then
	report_status failed "$BACKUP_SCRIPT is missing; cannot back up before updating"
	die "$BACKUP_SCRIPT is missing; cannot back up before upgrading"
fi
say "Backing up the database before changing anything"
report_status backing_up "Backing up the database"
if ! WCWS_INSTALL_DIR="$INSTALL_DIR" "$BACKUP_SCRIPT" --keep 30; then
	report_status failed "The database backup failed, so the update was not started"
	die "backup failed; the upgrade was not started"
fi

ROLLBACK="$INSTALL_DIR/rollback/${OLD_VERSION:-unknown}-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$ROLLBACK/traefik"
cp "$INSTALL_DIR/compose.yaml" "$ROLLBACK/"
cp "$INSTALL_DIR/traefik/dynamic.yml" "$ROLLBACK/traefik/"
if [ -f "$INSTALL_DIR/compose.single-server.yaml" ] && [ -f "$INSTALL_DIR/traefik/dynamic.single-server.yml" ]; then
	cp "$INSTALL_DIR/compose.single-server.yaml" "$ROLLBACK/"
	cp "$INSTALL_DIR/traefik/dynamic.single-server.yml" "$ROLLBACK/traefik/"
fi
cp "$ENV_FILE" "$ROLLBACK/.env"
chmod 600 "$ROLLBACK/.env"
say "Saved the current configuration in $ROLLBACK"

say "Loading the new images"
report_status loading "Loading the new images"
if ! docker load --input "$SRC/images.tar" >/dev/null; then
	report_status failed "The new images could not be loaded; nothing was changed"
	die "docker load failed; nothing was changed"
fi

rollback_help() {
	cat <<EOM
Rollback (the old images are still loaded): sudo wcws-updater rollback, or by hand:
  cd $INSTALL_DIR
  cp $ROLLBACK/compose.yaml compose.yaml
  cp $ROLLBACK/traefik/dynamic.yml traefik/dynamic.yml
  cp $ROLLBACK/.env .env
  docker compose up -d
If $NEW_VERSION already migrated the database, restore the latest dump in $INSTALL_DIR/backups before starting
the old version (docs/OPERATIONS.md, "Restore").
EOM
}

# abort_upgrade <reason>: with --auto-rollback put the previous release back, otherwise say how; always exits 1.
abort_upgrade() {
	compose logs --no-color --tail 40 control-plane >&2 || true
	printf '\nerror: %s\n\n' "$1" >&2
	if [ "$AUTO_ROLLBACK" = 1 ]; then
		say "Rolling back to ${OLD_VERSION:-unknown}"
		if rollback_release "$ROLLBACK"; then
			report_status rolled_back "$1; rolled back to ${OLD_VERSION:-the previous version}, which is healthy"
			printf 'error: rolled back to %s\n' "${OLD_VERSION:-the previous version}" >&2
		else
			report_status failed "$1; the automatic rollback did not become healthy either (docs/RUNBOOK.md)"
			rollback_help >&2
		fi
	else
		report_status failed "$1"
		rollback_help >&2
	fi
	exit 1
}

install_release_files "$SRC" "$INSTALL_DIR"
ensure_update_dirs "$INSTALL_DIR"
ensure_berth_link "$INSTALL_DIR" || true
if single_server_on; then
	# The control plane's route file lives next to the apps' route files; keep it as new as this release.
	prepare_edge_dirs && sync_control_route || abort_upgrade "could not place the control plane route file for single-server mode"
fi
env_set "$ENV_FILE" WCWS_VERSION "$NEW_VERSION"
compose config --quiet || abort_upgrade "docker compose rejected the new configuration"

say "Starting $NEW_VERSION (was ${OLD_VERSION:-unknown})"
report_status restarting "Starting $NEW_VERSION"
compose up --detach --remove-orphans || abort_upgrade "docker compose could not start $NEW_VERSION"

report_status migrating "Waiting for $NEW_VERSION to migrate the database and pass its health check"
if wait_healthy control-plane 240 && wait_healthy traefik 60; then
	say "Upgraded to $NEW_VERSION and healthy"
	report_status healthy "Updated to $NEW_VERSION and healthy"
	rollback_help
	exit 0
fi
abort_upgrade "$NEW_VERSION did not become healthy"
