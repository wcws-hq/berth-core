#!/usr/bin/env bash
# kind-down.sh: deletes the wcws-dev cluster, the wcws-registry container and its data volume,
# and the docker `kind` network when kind-up.sh created it and nothing else uses it.
# Never touches ~/.kube/config. Safe to re-run.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KIND="$ROOT/.tools/kind"
CLUSTER="wcws-dev"

say() { printf 'kind-down: %s\n' "$*"; }

if [ -x "$KIND" ]; then
	if "$KIND" get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
		"$KIND" delete cluster --name "$CLUSTER" --kubeconfig "$ROOT/data/kind/kubeconfig"
	else
		say "cluster $CLUSTER not found"
	fi
else
	say "$KIND not found, removing node containers directly"
	docker rm -f "${CLUSTER}-control-plane" >/dev/null 2>&1 || true
fi

if docker container inspect wcws-registry >/dev/null 2>&1; then
	docker rm -f wcws-registry >/dev/null
	say "removed wcws-registry"
fi
docker volume rm wcws-registry-data >/dev/null 2>&1 || true

if [ "$(docker network inspect -f '{{index .Labels "wcws.io/created-by"}}' kind 2>/dev/null || true)" = "kind-up" ]; then
	if [ -z "$(docker network inspect -f '{{range .Containers}}x{{end}}' kind 2>/dev/null)" ]; then
		docker network rm kind >/dev/null 2>&1 || true
		say "removed docker network kind"
	fi
fi
rm -f "$ROOT/data/kind/kubeconfig" "$ROOT/data/kind/kind-config.yaml" "$ROOT/data/kind/ports.env"
say "done"
