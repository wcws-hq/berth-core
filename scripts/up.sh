#!/usr/bin/env bash
# One command to run Berth on this Mac.
#
#   pnpm stack:up              Postgres + API + web UI + a Docker agent for this machine
#   pnpm stack:up -- --k8s     the above plus the kind cluster `wcws-dev` and a Kubernetes agent
#   pnpm stack:up -- --no-build  reuse existing dist/ output
#
# Everything binds to 127.0.0.1. State lives in ./data (gitignored). Stop with `pnpm stack:down`.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
DATA="$ROOT/data"

WITH_K8S=0
DO_BUILD=1
for arg in "$@"; do
	case "$arg" in
	--k8s) WITH_K8S=1 ;;
	--no-build) DO_BUILD=0 ;;
	-h | --help)
		sed -n '2,9p' "$0"
		exit 0
		;;
	*)
		echo "up: unknown option $arg" >&2
		exit 2
		;;
	esac
done

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() {
	printf '\033[1;31mup: %s\033[0m\n' "$*" >&2
	exit 1
}

command -v node >/dev/null || die "node is required"
command -v pnpm >/dev/null || die "pnpm is required"
command -v docker >/dev/null || die "docker is required"
docker info >/dev/null 2>&1 || die "Docker is not running. Start Docker Desktop and retry."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || die "Node 24 or newer is required (found $(node -v))"

mkdir -p "$DATA/run" "$DATA/logs"

say "Installing dependencies"
pnpm install --frozen-lockfile >/dev/null

say "Starting Postgres"
bash scripts/db-up.sh

if [ "$DO_BUILD" = 1 ]; then
	say "Building (api, agent, cli, web)"
	node scripts/build.mjs >"$DATA/logs/build.out" 2>&1 || {
		tail -40 "$DATA/logs/build.out"
		die "build failed, see data/logs/build.out"
	}
fi
[ -f apps/api/dist/main.mjs ] || die "apps/api/dist/main.mjs missing; run without --no-build"

set -a
# shellcheck disable=SC1091
. "$DATA/.env"
set +a
export WCWS_DATA_DIR="$DATA"
export WCWS_MIGRATIONS_DIR="$ROOT/packages/db/drizzle"
export WCWS_WEB_DIST="$ROOT/apps/web/dist"
export NODE_ENV=production
BASE_URL="${WCWS_BASE_URL:-http://127.0.0.1:4100}"

start_bg() { # name, logfile, command...
	local name="$1" log="$2"
	shift 2
	if [ -f "$DATA/run/$name.pid" ] && kill -0 "$(cat "$DATA/run/$name.pid")" 2>/dev/null; then
		say "$name already running (pid $(cat "$DATA/run/$name.pid"))"
		return 0
	fi
	# Job control gives the child its own process group, so it outlives this script and the terminal.
	(
		set -m
		nohup "$@" >>"$log" 2>&1 &
		echo $! >"$DATA/run/$name.pid"
	)
}

say "Starting API on $BASE_URL"
start_bg api "$DATA/logs/api.out" node apps/api/dist/main.mjs
ready=0
for _ in $(seq 1 60); do
	if curl -fsS "$BASE_URL/readyz" >/dev/null 2>&1; then
		ready=1
		break
	fi
	sleep 1
done
[ "$ready" = 1 ] || {
	tail -40 "$DATA/logs/api.out"
	die "API did not become ready, see data/logs/api.out"
}

CLI=(node apps/cli/dist/main.mjs)

if [ ! -d "$DATA/agents/docker/agent" ] || [ ! -f "$DATA/agents/docker/agent/agent.json" ]; then
	say "First run: finish setup in your browser"
	"${CLI[@]}" setup-token || true
	printf '\nWaiting for the owner account to be created (Ctrl+C to abort, run `pnpm stack:up` again later)...\n'
fi

enroll_agent() { # name runtime [extra agent args...]
	local name="$1" runtime="$2"
	shift 2
	local dir="$DATA/agents/$name"
	mkdir -p "$dir"
	if [ ! -f "$dir/agent/agent.json" ]; then
		local token=""
		for _ in $(seq 1 900); do # 30 minutes
			if token="$("${CLI[@]}" enroll-token --name "this-mac-$name" --runtime "$runtime" 2>/dev/null)" && [ -n "$token" ]; then
				break
			fi
			token=""
			sleep 2
		done
		[ -n "$token" ] || die "timed out waiting for setup to complete"
		say "Enrolling $name agent"
		WCWS_JOIN_TOKEN="$token" node apps/agent/dist/main.mjs enroll --runtime "$runtime" --data-dir "$dir" "$@"
	fi
	start_bg "agent-$name" "$DATA/logs/agent-$name.out" node apps/agent/dist/main.mjs run --data-dir "$dir"
}

enroll_agent docker docker --enable-build

if [ "$WITH_K8S" = 1 ]; then
	say "Bringing up the kind cluster (first run downloads images)"
	bash scripts/kind-up.sh
	enroll_agent k8s kubernetes --kubeconfig "$DATA/kind/kubeconfig" --context kind-wcws-dev
fi

cat <<EOF

$(printf '\033[1;32m')Berth is running$(printf '\033[0m')
  UI            $BASE_URL
  Logs          data/logs/*.log  (platform)   data/logs/*.out  (process output)
  Edge proxy    http://*.localhost:${WCWS_EDGE_HTTP_PORT:-8088}  (apps you deploy with a .localhost domain)
  Stop          pnpm stack:down
EOF
