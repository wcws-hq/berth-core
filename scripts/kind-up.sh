#!/usr/bin/env bash
# kind-up.sh: creates (or converges) the Berth Kubernetes dev cluster. Safe to re-run.
#
# Cluster workflow
#   scripts/kind-up.sh     create or repair everything below, then prove NetworkPolicy enforcement
#   scripts/kind-down.sh   delete the cluster and the local registry
#
# What it builds (nothing is installed globally, ~/.kube/config is never read or written)
#   .tools/kind                 kind v0.33.0, downloaded and checked against the release sha256
#   cluster  wcws-dev           one node, Kubernetes v1.37.0 (kindest/node pinned by digest)
#   kubeconfig                  data/kind/kubeconfig   (always pass it explicitly)
#   registry wcws-registry      registry:2.8.3 on 127.0.0.1:5001, wired into containerd on the node,
#                               so pods can pull `localhost:5001/<image>`
#   metrics-server v0.9.1       patched with --kubelet-insecure-tls (kind kubelets have self-signed certs)
#   Traefik (Helm chart 42.4.0) namespace wcws-ingress, NodePort 30080/30443, dashboard off,
#                               reachable on http://127.0.0.1:8090 and https://127.0.0.1:8453 (if another
#                               local process owns a default port, the next free one is used and recorded
#                               in data/kind/ports.env, which the integration tests read)
#   NetworkPolicy               enforced by kindnet (default CNI in this kind release). The script PROVES it
#                               with two throwaway namespaces on every run; set WCWS_KIND_SKIP_NETPOL_TEST=1 to skip.
#
# Using the cluster
#   export KUBECONFIG="$PWD/data/kind/kubeconfig"        # for kubectl/helm in this shell only
#   curl -H 'Host: whoami.k8s.localhost' http://127.0.0.1:8090/
#   The Berth agent is pointed at it with K8sRuntime.create({ kubeconfigPath: "data/kind/kubeconfig" }).
#   Agent RBAC to run with least privilege instead of cluster-admin: deploy/k8s/agent-rbac.yaml
#   (see deploy/k8s/README.md).
#
# Requirements: docker (running), helm 3+/4 in PATH, curl, shasum or sha256sum. Network access to
# github.com, helm.traefik.io, registry.k8s.io and docker.io on first run.
#
# Tunables (environment): WCWS_KIND_HTTP_PORT / WCWS_KIND_HTTPS_PORT (first-run host ports), WCWS_KIND_SUBNET (default 10.90.0.0/24, only used when Docker cannot pick a
# subnet for the `kind` network itself, e.g. all default address pools are in use).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLS="$ROOT/.tools"
DATA="$ROOT/data/kind"
KUBECONFIG_PATH="$DATA/kubeconfig"

KIND_VERSION="v0.33.0"
NODE_IMAGE="kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5"
CLUSTER="wcws-dev"
NODE="${CLUSTER}-control-plane"
REGISTRY="wcws-registry"
REGISTRY_IMAGE="registry:2.8.3"
REGISTRY_VOLUME="wcws-registry-data"
REGISTRY_PORT=5001
HTTP_HOST_PORT="${WCWS_KIND_HTTP_PORT:-8090}"
HTTPS_HOST_PORT="${WCWS_KIND_HTTPS_PORT:-8453}"
METRICS_SERVER_VERSION="v0.9.1"
METRICS_SERVER_SHA256="3c7f57cdbee0f57fb0259a150e8f6d6cb4f29d72d1aa5dce8803151dd6d4c2a1"
TRAEFIK_CHART_VERSION="42.4.0"
TRAEFIK_REPO="https://helm.traefik.io/traefik"
INGRESS_NS="wcws-ingress"
NETPOL_IMAGE="registry.k8s.io/e2e-test-images/agnhost:2.53"

say() { printf 'kind-up: %s\n' "$*"; }
die() {
	printf 'kind-up: %s\n' "$*" >&2
	exit 1
}

sha256_of() {
	if command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d' ' -f1
	else
		sha256sum "$1" | cut -d' ' -f1
	fi
}

port_free() {
	! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

kc() {
	docker exec -i "$NODE" kubectl --kubeconfig=/etc/kubernetes/admin.conf "$@"
}

# Host ports are fixed once the cluster exists (recorded in data/kind/ports.env). On first creation, if
# the default is taken by another local project, the next free port above it is used and recorded.
pick_ports() {
	if docker container inspect "$NODE" >/dev/null 2>&1; then
		[ -f "$DATA/ports.env" ] || die "cluster exists but $DATA/ports.env is missing; run scripts/kind-down.sh first"
		HTTP_HOST_PORT="$(grep '^WCWS_KIND_HTTP_PORT=' "$DATA/ports.env" | cut -d= -f2)"
		HTTPS_HOST_PORT="$(grep '^WCWS_KIND_HTTPS_PORT=' "$DATA/ports.env" | cut -d= -f2)"
		return
	fi
	local want
	for want in HTTP_HOST_PORT HTTPS_HOST_PORT; do
		local p="${!want}" limit=$((${!want} + 50))
		while ! port_free "$p"; do
			p=$((p + 1))
			[ "$p" -le "$limit" ] || die "no free host port from ${!want} to $limit"
		done
		if [ "$p" != "${!want}" ]; then
			say "host port ${!want} is in use by another process, using $p instead"
		fi
		printf -v "$want" '%s' "$p"
	done
	mkdir -p "$DATA"
	printf 'WCWS_KIND_HTTP_PORT=%s\nWCWS_KIND_HTTPS_PORT=%s\n' "$HTTP_HOST_PORT" "$HTTPS_HOST_PORT" >"$DATA/ports.env"
}

preflight() {
	command -v docker >/dev/null 2>&1 || die "docker not found in PATH"
	docker info >/dev/null 2>&1 || die "docker daemon is not reachable"
	command -v helm >/dev/null 2>&1 || die "helm not found in PATH (brew install helm)"
	command -v curl >/dev/null 2>&1 || die "curl not found in PATH"
	pick_ports
	if ! docker container inspect "$REGISTRY" >/dev/null 2>&1; then
		port_free "$REGISTRY_PORT" || die "host port $REGISTRY_PORT is already in use"
	fi
}

ensure_kind() {
	local os arch asset expected sum
	case "$(uname -s)" in
	Darwin) os=darwin ;;
	Linux) os=linux ;;
	*) die "unsupported OS $(uname -s)" ;;
	esac
	case "$(uname -m)" in
	arm64 | aarch64) arch=arm64 ;;
	x86_64 | amd64) arch=amd64 ;;
	*) die "unsupported architecture $(uname -m)" ;;
	esac
	asset="kind-${os}-${arch}"
	mkdir -p "$TOOLS"
	KIND="$TOOLS/kind"
	if [ -x "$KIND" ] && "$KIND" version 2>/dev/null | grep -q "kind ${KIND_VERSION} "; then
		return
	fi
	say "downloading kind ${KIND_VERSION} (${os}/${arch})"
	local base="https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}"
	local tmp
	tmp="$(mktemp -d)"
	curl -fsSL -o "$tmp/$asset" "$base/$asset"
	curl -fsSL -o "$tmp/$asset.sha256sum" "$base/$asset.sha256sum"
	expected="$(cut -d' ' -f1 "$tmp/$asset.sha256sum")"
	sum="$(sha256_of "$tmp/$asset")"
	if [ -z "$expected" ] || [ "$expected" != "$sum" ]; then
		rm -rf "$tmp"
		die "sha256 mismatch for $asset (expected ${expected:-none}, got $sum)"
	fi
	chmod 755 "$tmp/$asset"
	mv "$tmp/$asset" "$KIND"
	rm -rf "$tmp"
	say "kind ${KIND_VERSION} verified (sha256 ${sum})"
}

# kind uses an existing docker network called "kind". Docker can fail to allocate one when its default
# address pools are exhausted by other compose projects, so fall back to an explicit subnet.
ensure_network() {
	docker network inspect kind >/dev/null 2>&1 && return
	if docker network create -d bridge -o com.docker.network.bridge.enable_ip_masquerade=true \
		--label wcws.io/created-by=kind-up kind >/dev/null 2>&1; then
		return
	fi
	local subnet="${WCWS_KIND_SUBNET:-10.90.0.0/24}"
	say "docker could not pick a subnet for the kind network, using $subnet"
	docker network create -d bridge -o com.docker.network.bridge.enable_ip_masquerade=true \
		--subnet "$subnet" --label wcws.io/created-by=kind-up kind >/dev/null
}

ensure_registry() {
	local state
	state="$(docker container inspect -f '{{.State.Running}}' "$REGISTRY" 2>/dev/null || true)"
	if [ "$state" = "true" ]; then
		:
	elif [ "$state" = "false" ]; then
		docker start "$REGISTRY" >/dev/null
	else
		say "starting local registry $REGISTRY on 127.0.0.1:${REGISTRY_PORT}"
		docker volume create "$REGISTRY_VOLUME" >/dev/null
		docker run -d --name "$REGISTRY" --restart=always \
			--network kind \
			-p "127.0.0.1:${REGISTRY_PORT}:5000" \
			-v "${REGISTRY_VOLUME}:/var/lib/registry" \
			--cap-drop ALL --security-opt no-new-privileges \
			--label wcws.io/managed=true \
			"$REGISTRY_IMAGE" >/dev/null
	fi
	if [ "$(docker container inspect -f '{{if index .NetworkSettings.Networks "kind"}}yes{{end}}' "$REGISTRY")" != "yes" ]; then
		docker network connect kind "$REGISTRY"
	fi
}

write_kind_config() {
	mkdir -p "$DATA"
	cat >"$DATA/kind-config.yaml" <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: ${CLUSTER}
networking:
  ipFamily: ipv4
  apiServerAddress: 127.0.0.1
nodes:
  - role: control-plane
    image: ${NODE_IMAGE}
    extraPortMappings:
      - containerPort: 30080
        hostPort: ${HTTP_HOST_PORT}
        listenAddress: 127.0.0.1
        protocol: TCP
      - containerPort: 30443
        hostPort: ${HTTPS_HOST_PORT}
        listenAddress: 127.0.0.1
        protocol: TCP
containerdConfigPatches:
  - |-
    [plugins."io.containerd.grpc.v1.cri".registry]
      config_path = "/etc/containerd/certs.d"
EOF
}

ensure_cluster() {
	if "$KIND" get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
		say "cluster $CLUSTER already exists"
		docker start "$NODE" >/dev/null 2>&1 || true
	else
		write_kind_config
		say "creating cluster $CLUSTER (first run pulls the node image, a few minutes)"
		"$KIND" create cluster --config "$DATA/kind-config.yaml" --kubeconfig "$KUBECONFIG_PATH" --wait 180s
	fi
	"$KIND" export kubeconfig --name "$CLUSTER" --kubeconfig "$KUBECONFIG_PATH"
	chmod 600 "$KUBECONFIG_PATH"
}

wire_registry() {
	local dir="/etc/containerd/certs.d/localhost:${REGISTRY_PORT}"
	docker exec "$NODE" mkdir -p "$dir"
	printf '[host."http://%s:5000"]\n' "$REGISTRY" | docker exec -i "$NODE" cp /dev/stdin "$dir/hosts.toml"
	kc apply -f - >/dev/null <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: local-registry-hosting
  namespace: kube-public
data:
  localRegistryHosting.v1: |
    host: "localhost:${REGISTRY_PORT}"
    help: "https://kind.sigs.k8s.io/docs/user/local-registry/"
EOF
}

install_metrics_server() {
	local cache="$TOOLS/metrics-server-${METRICS_SERVER_VERSION}.yaml"
	if [ ! -f "$cache" ] || [ "$(sha256_of "$cache")" != "$METRICS_SERVER_SHA256" ]; then
		say "downloading metrics-server ${METRICS_SERVER_VERSION}"
		curl -fsSL -o "$cache" \
			"https://github.com/kubernetes-sigs/metrics-server/releases/download/${METRICS_SERVER_VERSION}/components.yaml"
		[ "$(sha256_of "$cache")" = "$METRICS_SERVER_SHA256" ] || die "sha256 mismatch for metrics-server manifest"
	fi
	# The checksum above covers the pristine manifest; the flag is added on the fly.
	sed 's|^\( *\)- --metric-resolution=15s$|&\n\1- --kubelet-insecure-tls|' "$cache" | kc apply -f - >/dev/null
	kc -n kube-system rollout status deployment/metrics-server --timeout=180s
}

install_traefik() {
	mkdir -p "$TOOLS/helm/cache" "$TOOLS/helm/config" "$TOOLS/helm/data"
	say "installing Traefik chart ${TRAEFIK_CHART_VERSION} into ${INGRESS_NS}"
	HELM_CACHE_HOME="$TOOLS/helm/cache" HELM_CONFIG_HOME="$TOOLS/helm/config" HELM_DATA_HOME="$TOOLS/helm/data" \
		helm upgrade --install traefik traefik \
		--repo "$TRAEFIK_REPO" --version "$TRAEFIK_CHART_VERSION" \
		--namespace "$INGRESS_NS" --create-namespace \
		--kubeconfig "$KUBECONFIG_PATH" \
		--values "$ROOT/deploy/k8s/traefik-values.yaml" \
		--wait --timeout 5m >/dev/null
	kc label namespace "$INGRESS_NS" --overwrite \
		pod-security.kubernetes.io/enforce=restricted \
		pod-security.kubernetes.io/warn=restricted \
		pod-security.kubernetes.io/audit=restricted >/dev/null
}

cleanup_netpol() {
	kc delete namespace wcws-nptest-srv wcws-nptest-cli --ignore-not-found --wait=false >/dev/null 2>&1 || true
}

# Throwaway proof that NetworkPolicy is enforced rather than silently ignored.
netpol_selftest() {
	if [ "${WCWS_KIND_SKIP_NETPOL_TEST:-0}" = "1" ]; then
		say "skipping NetworkPolicy enforcement test (WCWS_KIND_SKIP_NETPOL_TEST=1)"
		return
	fi
	say "proving NetworkPolicy enforcement"
	srv=wcws-nptest-srv
	cli=wcws-nptest-cli
	trap cleanup_netpol EXIT
	kc delete namespace "$srv" "$cli" --ignore-not-found --wait=true >/dev/null
	kc apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata: {name: ${srv}}
---
apiVersion: v1
kind: Namespace
metadata: {name: ${cli}}
---
apiVersion: v1
kind: Pod
metadata: {name: srv, namespace: ${srv}, labels: {app: srv}}
spec:
  containers:
    - name: srv
      image: ${NETPOL_IMAGE}
      args: [netexec, --http-port=8080]
      ports: [{containerPort: 8080}]
---
apiVersion: v1
kind: Service
metadata: {name: srv, namespace: ${srv}}
spec:
  selector: {app: srv}
  ports: [{port: 8080}]
---
apiVersion: v1
kind: Pod
metadata: {name: cli, namespace: ${cli}}
spec:
  containers:
    - name: cli
      image: ${NETPOL_IMAGE}
      args: [pause]
EOF
	kc -n "$srv" wait --for=condition=Ready pod/srv --timeout=180s >/dev/null
	kc -n "$cli" wait --for=condition=Ready pod/cli --timeout=180s >/dev/null
	reach() { kc -n "$cli" exec cli -- /agnhost connect "srv.${srv}.svc:8080" --timeout=3s >/dev/null 2>&1; }

	local up=0 i
	for i in 1 2 3 4 5 6 7 8 9 10; do
		if reach; then
			up=1
			break
		fi
		sleep 2
	done
	[ "$up" = 1 ] || die "baseline connectivity failed before any policy (cluster networking is broken)"
	kc apply -f - >/dev/null <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: default-deny-ingress, namespace: ${srv}}
spec: {podSelector: {}, policyTypes: [Ingress]}
EOF
	local blocked=0
	for i in 1 2 3 4 5 6; do
		if ! reach; then
			blocked=1
			break
		fi
		sleep 2
	done
	[ "$blocked" = 1 ] || die "NetworkPolicy is NOT enforced: traffic still flows under default-deny"
	kc apply -f - >/dev/null <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: allow-from-cli, namespace: ${srv}}
spec:
  podSelector: {}
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: ${cli}}}
EOF
	local allowed=0
	for i in 1 2 3 4 5 6; do
		if reach; then
			allowed=1
			break
		fi
		sleep 2
	done
	[ "$allowed" = 1 ] || die "NetworkPolicy allow rule did not restore traffic"
	cleanup_netpol
	trap - EXIT
	say "NetworkPolicy enforced (default-deny blocks, explicit allow restores)"
}

main() {
	preflight
	ensure_kind
	ensure_network
	ensure_registry
	ensure_cluster
	wire_registry
	install_metrics_server
	install_traefik
	netpol_selftest
	say "ready"
	say "  kubeconfig : $KUBECONFIG_PATH"
	say "  ingress    : http://127.0.0.1:${HTTP_HOST_PORT}  https://127.0.0.1:${HTTPS_HOST_PORT}"
	say "  registry   : localhost:${REGISTRY_PORT}"
}

main "$@"
