#!/usr/bin/env bash
# Stops everything `pnpm stack:up` started.
#   pnpm stack:down             stop API and agents, leave Postgres, edge proxy and your workloads running
#   pnpm stack:down -- --all    also stop Postgres and remove every wcws workload container
#   pnpm stack:down -- --k8s    also delete the kind cluster and local registry
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="$PWD/data"

ALL=0
K8S=0
for arg in "$@"; do
	case "$arg" in
	--all) ALL=1 ;;
	--k8s) K8S=1 ;;
	*)
		echo "down: unknown option $arg" >&2
		exit 2
		;;
	esac
done

stop_pid() {
	local f="$1" pid
	[ -f "$f" ] || return 0
	pid="$(cat "$f")"
	if kill -0 "$pid" 2>/dev/null; then
		kill "$pid" 2>/dev/null || true
		for _ in $(seq 1 20); do
			kill -0 "$pid" 2>/dev/null || break
			sleep 0.5
		done
		kill -9 "$pid" 2>/dev/null || true
	fi
	rm -f "$f"
	echo "stopped $(basename "$f" .pid)"
}

for f in "$DATA"/run/agent-*.pid "$DATA"/run/api.pid; do
	[ -e "$f" ] && stop_pid "$f"
done

if [ "$ALL" = 1 ]; then
	ids="$(docker ps -aq --filter label=wcws.io/managed=true)"
	# shellcheck disable=SC2086
	[ -n "$ids" ] && docker rm -f $ids >/dev/null && echo "removed wcws workload containers"
	docker rm -f wcws-edge-proxy >/dev/null 2>&1 && echo "removed wcws-edge-proxy" || true
	docker compose --env-file "$DATA/.env" -f deploy/compose.dev.yml stop postgres >/dev/null 2>&1 && echo "stopped postgres" || true
fi

if [ "$K8S" = 1 ]; then
	bash scripts/kind-down.sh
fi
