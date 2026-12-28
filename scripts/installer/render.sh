#!/usr/bin/env bash
# Turn the bootstrap templates into the two files you publish.
#
#   scripts/installer/render.sh <output dir>
#
# Writes <output dir>/install and <output dir>/agent: scripts/installer/install.sh and install-agent.sh with the shared
# code (bootstrap-lib.sh) pasted in and the three placeholders filled from:
#   BERTH_RELEASE_BASE_URL  https URL of the directory that holds release.json and the tarballs
#   BERTH_GET_URL           https URL the two scripts are served from (for example https://get.example.com)
#   BERTH_PUBLIC_KEY_FILE   PEM file with the Ed25519 public key(s) (default deploy/release-public-key.pem)
# A value that is missing stays a "@...@" placeholder and the rendered script refuses to run, which is what you want
# for a build that is not meant to be installed. The script reports what it left open.
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
ROOT="$PWD"

die() {
	printf 'render: %s\n' "$*" >&2
	exit 1
}

[ $# -eq 1 ] || die "usage: scripts/installer/render.sh <output dir>"
OUT="$1"
KEY_FILE="${BERTH_PUBLIC_KEY_FILE:-$ROOT/deploy/release-public-key.pem}"
BASE_URL="${BERTH_RELEASE_BASE_URL:-@BERTH_RELEASE_BASE_URL@}"
GET_URL="${BERTH_GET_URL:-@BERTH_GET_URL@}"
case "$BASE_URL" in @*) ;; https://*) ;; *) die "BERTH_RELEASE_BASE_URL must be an https URL" ;; esac
case "$GET_URL" in @*) ;; https://*) ;; *) die "BERTH_GET_URL must be an https URL" ;; esac
case "$BASE_URL$GET_URL" in *[[:space:]\'\"\\\`\$]*) die "the URLs may not contain spaces, quotes, backslashes, backticks or \$" ;; esac

KEYS=""
if [ -f "$KEY_FILE" ]; then
	KEYS="$(awk '/^-----BEGIN PUBLIC KEY-----$/ { on = 1 } on { print } /^-----END PUBLIC KEY-----$/ { on = 0 }' "$KEY_FILE")"
fi
[ -n "$KEYS" ] || KEYS="@BERTH_PUBLIC_KEY@"

mkdir -p "$OUT"
render_one() { # render_one <template> <output name>
	BASE="$BASE_URL" GET="$GET_URL" KEYS="$KEYS" LIB="$ROOT/scripts/installer/bootstrap-lib.sh" awk '
		function rep(s, from, to,   out, i) {
			out = ""
			while ((i = index(s, from)) > 0) { out = out substr(s, 1, i - 1) to; s = substr(s, i + length(from)) }
			return out s
		}
		$0 == "# @BOOTSTRAP_LIB@" { while ((getline line < ENVIRON["LIB"]) > 0) print line; next }
		{
			$0 = rep($0, "@BERTH_RELEASE_BASE_URL@", ENVIRON["BASE"])
			$0 = rep($0, "@BERTH_GET_URL@", ENVIRON["GET"])
			$0 = rep($0, "@BERTH_PUBLIC_KEY@", ENVIRON["KEYS"])
			print
		}' "$ROOT/scripts/installer/$1" >"$OUT/$2.tmp"
	mv "$OUT/$2.tmp" "$OUT/$2"
	chmod 0644 "$OUT/$2"
}
render_one install.sh install
render_one install-agent.sh agent

OPEN=""
case "$BASE_URL" in @*) OPEN="$OPEN release URL (BERTH_RELEASE_BASE_URL)" ;; esac
case "$GET_URL" in @*) OPEN="$OPEN get URL (BERTH_GET_URL)" ;; esac
case "$KEYS" in @*) OPEN="$OPEN public key (deploy/release-public-key.pem)" ;; esac
if [ -n "$OPEN" ]; then
	printf 'render: wrote %s/install and %s/agent, still open:%s. They refuse to run until these are set.\n' "$OUT" "$OUT" "$OPEN" >&2
else
	printf 'render: wrote %s/install and %s/agent (release URL %s, key pinned)\n' "$OUT" "$OUT" "$BASE_URL"
fi
