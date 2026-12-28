#!/usr/bin/env bash
# Serialises pnpm invocations so concurrent workers cannot corrupt pnpm-lock.yaml.
# Usage: scripts/pnpm-locked.sh add --filter @wcws/api some-package
set -euo pipefail
lock=/tmp/wcws-pnpm.lock
waited=0
until mkdir "$lock" 2>/dev/null; do
	sleep 1
	waited=$((waited + 1))
	if [ "$waited" -gt 300 ]; then
		echo "pnpm-locked: gave up waiting for $lock" >&2
		exit 1
	fi
done
trap 'rmdir "$lock"' EXIT
cd "$(dirname "$0")/.."
pnpm "$@"
