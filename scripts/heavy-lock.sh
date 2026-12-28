#!/usr/bin/env bash
# Runs a command while holding a machine-wide lock, so only ONE Docker/kind-heavy test run
# executes at a time. Concurrent integration suites overload the Docker VM and the kind API
# server, which produces timing flakes that look like real failures.
#
#   scripts/heavy-lock.sh pnpm --filter @wcws/runtime-docker test
#
# Waits up to 30 minutes. A lock whose owner process is gone is reclaimed.
set -euo pipefail
lock=/tmp/wcws-heavy.lock
waited=0
until mkdir "$lock" 2>/dev/null; do
	owner="$(cat "$lock/pid" 2>/dev/null || true)"
	if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
		rm -rf "$lock"
		continue
	fi
	[ $((waited % 30)) -eq 0 ] && echo "heavy-lock: waiting for pid ${owner:-?} (${waited}s)..." >&2
	sleep 5
	waited=$((waited + 5))
	[ "$waited" -gt 1800 ] && {
		echo "heavy-lock: gave up after 30 minutes" >&2
		exit 1
	}
done
echo $$ >"$lock/pid"
trap 'rm -rf "$lock"' EXIT
"$@"
