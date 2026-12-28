#!/usr/bin/env bash
# Back up the control-plane database and the master key.
#
#   ./backup-db.sh [--out DIR] [--keep N] [--plain-key]
#
# Writes wcws-db-<utc timestamp>.dump (pg_dump custom format) into DIR (default <install dir>/backups, mode 700).
# When WCWS_BACKUP_AGE_RECIPIENT (an age1... public key, from the environment or .env) is set, the dump and a
# copy of the master key (/data/keys/master.keys.json) are encrypted to it with age and no plaintext is kept.
# Without a recipient only the database is written and you are told how to copy the key. --plain-key writes
# the key unencrypted next to the dump (mode 600); keep it on a different machine than the database dump.
# --keep N prunes older wcws-db-* files, default 14.
set -euo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SRC/lib.sh"

INSTALL_DIR="$(resolve_install_dir "$SRC")"
OUT=""
KEEP=14
PLAIN_KEY=0
while [ $# -gt 0 ]; do
	case "$1" in
	--out)
		[ $# -ge 2 ] || die "--out needs a value"
		OUT="$2"
		shift 2
		;;
	--keep)
		[ $# -ge 2 ] || die "--keep needs a value"
		KEEP="$2"
		shift 2
		;;
	--plain-key)
		PLAIN_KEY=1
		shift
		;;
	-h | --help)
		sed -n '2,12p' "${BASH_SOURCE[0]}"
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
done
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 1 ] || die "--keep must be a positive integer"
[ -f "$INSTALL_DIR/.env" ] || die "no installation found in $INSTALL_DIR (set WCWS_INSTALL_DIR)"
require_docker

OUT="${OUT:-$INSTALL_DIR/backups}"
RECIPIENT="${WCWS_BACKUP_AGE_RECIPIENT:-$(env_get "$INSTALL_DIR/.env" WCWS_BACKUP_AGE_RECIPIENT)}"
if [ -n "$RECIPIENT" ]; then
	need age
	[[ "$RECIPIENT" =~ ^age1[a-z0-9]+$ ]] || die "WCWS_BACKUP_AGE_RECIPIENT must be an age public key (age1...)"
fi

mkdir -p "$OUT"
chmod 0700 "$OUT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP="$OUT/wcws-db-$STAMP.dump"
KEY_OUT="$OUT/wcws-masterkey-$STAMP.json"

write_file() { # write_file <path>: stdin to path, encrypted when a recipient is set, atomically
	local path="$1" tmp
	tmp="$path.partial"
	if [ -n "$RECIPIENT" ]; then
		age --recipient "$RECIPIENT" --output "$tmp.age" && mv "$tmp.age" "$path.age"
	else
		cat >"$tmp" && mv "$tmp" "$path"
	fi
}

say "Dumping the database"
if ! compose exec -T postgres pg_dump --username wcws --dbname wcws --format custom --no-owner | write_file "$DUMP"; then
	# The writer finishes even when pg_dump died half way, so a truncated file may already sit at the final name.
	rm -f "$DUMP" "$DUMP.age" "$DUMP.partial" "$DUMP.partial.age"
	die "pg_dump failed; is the postgres service running? (docker compose ps in $INSTALL_DIR)"
fi
if [ -n "$RECIPIENT" ]; then
	DUMP="$DUMP.age"
	KEY_OUT="$KEY_OUT.age"
fi
[ -s "$DUMP" ] || die "the dump file is empty: $DUMP"
say "Database dump written to $DUMP"

if [ -n "$RECIPIENT" ] || [ "$PLAIN_KEY" = 1 ]; then
	if compose exec -T control-plane cat /data/keys/master.keys.json | write_file "${KEY_OUT%.age}"; then
		[ -s "$KEY_OUT" ] || die "the master key copy is empty"
		say "Master key copy written to $KEY_OUT"
	else
		die "could not read /data/keys/master.keys.json from the control plane container"
	fi
	if [ -z "$RECIPIENT" ]; then
		warn "the master key copy is NOT encrypted. Move it off this server, and never store it with the database dump."
	fi
else
	warn "the master key was not copied (no age recipient configured)."
	warn "Without it the dump cannot decrypt any stored secret. Copy it to offline storage now:"
	warn "  docker compose --project-directory $INSTALL_DIR exec -T control-plane cat /data/keys/master.keys.json > master.keys.json"
	warn "or set WCWS_BACKUP_AGE_RECIPIENT in $INSTALL_DIR/.env to have this script encrypt it for you."
fi

# Keep the newest $KEEP database dumps (names sort by timestamp); key copies are never pruned.
count=0
while IFS= read -r old; do
	count=$((count + 1))
	if [ "$count" -gt "$KEEP" ]; then
		rm -f -- "$old"
		say "Pruned $old"
	fi
done < <(find "$OUT" -maxdepth 1 -type f -name 'wcws-db-*' | sort -r)
