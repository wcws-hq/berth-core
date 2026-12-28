#!/usr/bin/env bash
# Shared helpers for install.sh, upgrade.sh and backup-db.sh. Source it, do not run it.
# shellcheck shell=bash

say() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed"; }

# Where the installation lives: WCWS_INSTALL_DIR, else the directory of the calling script when it already
# holds a .env, else /opt/wcws-control. $1 is the calling script's directory.
resolve_install_dir() {
	if [ -n "${WCWS_INSTALL_DIR:-}" ]; then
		printf '%s\n' "$WCWS_INSTALL_DIR"
	elif [ -f "$1/.env" ]; then
		printf '%s\n' "$1"
	else
		printf '%s\n' "/opt/wcws-control"
	fi
}

require_docker() {
	need docker
	docker compose version >/dev/null 2>&1 || die "the Docker Compose v2 plugin is required (docker compose version failed)"
	docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon: run as root or as a member of the docker group"
}

# compose <args>: docker compose against the installation in $INSTALL_DIR. The release's docker-compose.prod.yml
# is installed as compose.yaml, the name `docker compose` finds by itself. In single-server mode (WCWS_SINGLE_SERVER=1
# in .env, written by the installer) compose.single-server.yaml is merged in, and a compose.override.yaml next to them
# is merged last, so local changes survive upgrades.
compose() {
	local files=(-f "$INSTALL_DIR/compose.yaml")
	if single_server_on && [ -f "$INSTALL_DIR/compose.single-server.yaml" ]; then
		files+=(-f "$INSTALL_DIR/compose.single-server.yaml")
	fi
	if [ -f "$INSTALL_DIR/compose.override.yaml" ]; then
		files+=(-f "$INSTALL_DIR/compose.override.yaml")
	fi
	docker compose --project-directory "$INSTALL_DIR" --env-file "$INSTALL_DIR/.env" "${files[@]}" "$@"
}

# env_get <file> <KEY>: the last active assignment, empty when unset.
env_get() {
	grep -E "^$2=" "$1" | tail -n 1 | cut -d= -f2- || true
}

# env_set <file> <KEY> <value>: replace the first active KEY= line, else append. The value never goes
# through a shell or a regex: it travels in the environment of awk.
env_set() {
	local file="$1" key="$2" value="$3" tmp
	tmp="$(mktemp "$file.XXXXXX")"
	KEY="$key" VALUE="$value" awk '
		BEGIN { done = 0; prefix = ENVIRON["KEY"] "=" }
		!done && index($0, prefix) == 1 { print prefix ENVIRON["VALUE"]; done = 1; next }
		{ print }
		END { if (!done) print prefix ENVIRON["VALUE"] }
	' "$file" >"$tmp"
	chmod 600 "$tmp"
	mv "$tmp" "$file"
}

# wait_healthy <service> [seconds]: poll the container health status; return 1 on failure or timeout.
wait_healthy() {
	local service="$1" timeout="${2:-180}" waited=0 id status
	id="$(compose ps -q "$service")"
	[ -n "$id" ] || return 1
	while [ "$waited" -lt "$timeout" ]; do
		status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo gone)"
		case "$status" in
		healthy) return 0 ;;
		unhealthy | exited | dead | gone) return 1 ;;
		esac
		sleep 3
		waited=$((waited + 3))
	done
	return 1
}

# install_release_files <source dir> <install dir>: copy the compose file (as compose.yaml), Traefik config, the pinned
# release key, the licence texts, the host updater with its systemd unit templates, and the scripts.
install_release_files() {
	local src="$1" dest="$2" file
	mkdir -p "$dest/traefik" "$dest/systemd"
	if [ "$src" -ef "$dest" ]; then
		return 0
	fi
	install -m 0644 "$src/docker-compose.prod.yml" "$dest/compose.yaml"
	install -m 0644 "$src/traefik/dynamic.yml" "$dest/traefik/dynamic.yml"
	install -m 0644 "$src/docker-compose.single-server.yml" "$dest/compose.single-server.yaml"
	install -m 0644 "$src/traefik/dynamic.single-server.yml" "$dest/traefik/dynamic.single-server.yml"
	install -m 0644 "$src/.env.example" "$dest/.env.example"
	for file in VERSION ARCH README.md LICENSE NOTICE THIRD_PARTY_NOTICES.md lib.sh ui.sh verify.sh release-public-key.pem; do
		install -m 0644 "$src/$file" "$dest/$file"
	done
	for unit in "$src"/systemd/*; do
		install -m 0644 "$unit" "$dest/systemd/$(basename "$unit")"
	done
	for file in install.sh upgrade.sh backup-db.sh wcws-updater.sh berth.sh uninstall.sh; do
		install -m 0755 "$src/$file" "$dest/$file"
	done
}

# random_hex <bytes>: hex from openssl, or from the kernel when openssl is not installed.
random_hex() {
	if command -v openssl >/dev/null 2>&1; then
		openssl rand -hex "$1"
	else
		head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
		printf '\n'
	fi
}

# ensure_berth_link <install dir>: make `berth` (the helper command) point at <install dir>/berth.sh. Root only, and it
# never replaces a file that is not a link to a berth.sh. BERTH_BIN_DIR (default /usr/local/bin) is where it goes.
ensure_berth_link() {
	local target="$1/berth.sh" bindir="${BERTH_BIN_DIR:-/usr/local/bin}" link
	link="$bindir/berth"
	[ "$(id -u)" = 0 ] && [ -d "$bindir" ] || return 0
	if [ ! -e "$link" ] && [ ! -L "$link" ]; then
		ln -s "$target" "$link"
	elif [ -L "$link" ] && [[ "$(readlink "$link")" == */berth.sh ]]; then
		ln -sfn "$target" "$link"
	else
		warn "$link exists and is not the Berth helper; left alone (use $target directly)"
		return 1
	fi
}

# Release verification (semver, SHA-256, Ed25519 manifest signatures) lives in verify.sh, which the agent swap helper
# shares. The functions below add the update status file and the rollback on top of it.
# shellcheck source=verify.sh
. "$(dirname "${BASH_SOURCE[0]}")/verify.sh"

# updater_requirements: what the host updater needs on top of verification: curl.
updater_requirements() { verify_requirements curl; }

# report_status <state> <message>: write the update status file the control plane shows. A no-op unless the
# updater exported WCWS_UPDATE_STATUS_FILE (so a plain ./upgrade.sh stays silent). States: checking, downloading,
# verifying, backing_up, loading, restarting, migrating, healthy, rolled_back, failed.
report_status() {
	[ -n "${WCWS_UPDATE_STATUS_FILE:-}" ] || return 0
	command -v jq >/dev/null 2>&1 || return 0
	local tmp
	tmp="$(mktemp "$(dirname "$WCWS_UPDATE_STATUS_FILE")/.status.XXXXXX")" || return 0
	jq -n --arg id "${WCWS_UPDATE_ID:-}" --arg state "$1" --arg message "$2" --arg from "${WCWS_UPDATE_FROM:-}" \
		--arg to "${WCWS_UPDATE_TO:-}" --arg started "${WCWS_UPDATE_STARTED:-}" --arg rollback "${WCWS_UPDATE_ROLLBACK:-}" \
		--arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
		'{schema: 1, id: $id, state: $state, message: $message, from: $from, to: $to, startedAt: $started, updatedAt: $now,
		  rollbackVersion: (if $rollback == "" then null else $rollback end)}' >"$tmp" || {
		rm -f "$tmp"
		return 0
	}
	chmod 644 "$tmp"
	mv -f "$tmp" "$WCWS_UPDATE_STATUS_FILE"
}

# rollback_release <saved config dir>: put the compose files and the image tag of the saved configuration back and
# start it. The images of that version must still be loaded (nothing in the release removes them).
rollback_release() {
	local dir="$1" old
	old="$(env_get "$dir/.env" WCWS_VERSION)"
	[[ "$old" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || {
		warn "$dir has no usable WCWS_VERSION"
		return 1
	}
	[ -f "$dir/compose.yaml" ] && [ -f "$dir/traefik/dynamic.yml" ] || {
		warn "$dir is incomplete"
		return 1
	}
	docker image inspect "wcws/control-plane:$old" >/dev/null 2>&1 || {
		warn "the image wcws/control-plane:$old is no longer loaded; reinstall that release with its install.sh"
		return 1
	}
	install -m 0644 "$dir/compose.yaml" "$INSTALL_DIR/compose.yaml"
	install -m 0644 "$dir/traefik/dynamic.yml" "$INSTALL_DIR/traefik/dynamic.yml"
	if [ -f "$dir/compose.single-server.yaml" ] && [ -f "$dir/traefik/dynamic.single-server.yml" ]; then
		install -m 0644 "$dir/compose.single-server.yaml" "$INSTALL_DIR/compose.single-server.yaml"
		install -m 0644 "$dir/traefik/dynamic.single-server.yml" "$INSTALL_DIR/traefik/dynamic.single-server.yml"
		if single_server_on; then sync_control_route; fi
	fi
	env_set "$INSTALL_DIR/.env" WCWS_VERSION "$old"
	compose up --detach --remove-orphans
	wait_healthy control-plane 240 && wait_healthy traefik 60
}

# latest_rollback_dir: the newest saved configuration under <install dir>/rollback, empty when there is none.
latest_rollback_dir() {
	local newest=""
	[ -d "$INSTALL_DIR/rollback" ] || return 0
	# shellcheck disable=SC2012
	newest="$(ls -1t "$INSTALL_DIR/rollback" 2>/dev/null | head -n 1)"
	[ -z "$newest" ] || printf '%s\n' "$INSTALL_DIR/rollback/$newest"
}

# ensure_update_dirs <install dir>: the directory the control plane writes update requests into (owned by its
# unprivileged user) and the directory of extra pinned release keys (owned by root, mounted read-only).
ensure_update_dirs() {
	mkdir -p "$1/updates" "$1/release-keys"
	chmod 0750 "$1/updates"
	chmod 0755 "$1/release-keys"
	if [ "$(id -u)" = 0 ]; then
		chown 10001:10001 "$1/updates"
	else
		warn "not running as root: $1/updates stays owned by $(id -un), so the control plane cannot request updates from the UI"
	fi
}

# ------------------------------------------------------------------------------------------------ single-server mode
# One machine runs the control plane and your apps, behind the control plane's own Traefik (docs/help/getting-started/
# how-it-works.md). It is on only when .env holds WCWS_SINGLE_SERVER=1, which install.sh or `berth apps enable` writes.
# Nothing here looks at the machine to decide; every helper reads that one setting.

# The Traefik container of the control plane in single-server mode; the local agent uses it as its edge proxy.
SS_PROXY_CONTAINER=wcws-control-traefik

# single_server_on: single-server mode is switched on in this installation's .env.
single_server_on() {
	[ -f "$INSTALL_DIR/.env" ] && [ "$(env_get "$INSTALL_DIR/.env" WCWS_SINGLE_SERVER)" = 1 ]
}

# agent_data_dir: where the local agent keeps its identity and the files it shares with Traefik.
agent_data_dir() {
	local dir=""
	if [ -f "$INSTALL_DIR/.env" ]; then dir="$(env_get "$INSTALL_DIR/.env" WCWS_AGENT_DATA_DIR)"; fi
	printf '%s\n' "${dir:-/var/lib/wcws-agent}"
}

# agent_prefix: where the local agent's program files live (BERTH_AGENT_PREFIX is for tests).
agent_prefix() { printf '%s\n' "${BERTH_AGENT_PREFIX:-/opt/wcws-agent}"; }

# local_node_name: the name this server's node has in the control plane: what the installer stored, else the host name.
local_node_name() {
	local name=""
	if [ -f "$INSTALL_DIR/.env" ]; then name="$(env_get "$INSTALL_DIR/.env" WCWS_LOCAL_NODE_NAME)"; fi
	[ -n "$name" ] || name="${BERTH_NODE_NAME:-$(hostname)}"
	printf '%s\n' "${name:0:64}"
}

# apps_conflicts <fresh 0|1>: one line per reason this machine cannot also host apps, nothing when it can. fresh is 1 when
# single-server mode is not on yet, so an agent that is already here is a conflict and not our own.
apps_conflicts() {
	local fresh="$1" project
	if docker container inspect wcws-edge-proxy >/dev/null 2>&1; then
		printf '%s\n' "a Berth edge proxy (the container wcws-edge-proxy) already runs here, so this machine already works as an app server"
	fi
	if docker network inspect wcws-edge >/dev/null 2>&1; then
		project="$(docker network inspect --format '{{index .Labels "com.docker.compose.project"}}' wcws-edge 2>/dev/null || true)"
		if [ "$project" != wcws-control ]; then
			printf '%s\n' "a Docker network named wcws-edge already exists and was not made by this installation"
		fi
	fi
	if [ "$fresh" = 1 ] && { [ -f "${BERTH_UNIT_DIR:-/etc/systemd/system}/wcws-agent.service" ] || [ -f "$(agent_data_dir)/agent/agent.json" ]; }; then
		printf '%s\n' "a Berth agent is already installed on this machine (wcws-agent); remove it first, or keep this machine as it is"
	fi
}

# apps_requirements: one line per missing tool the local agent's installation needs (the update tools verify the agent
# package against the signed manifest; systemd and setpriv run the agent).
apps_requirements() {
	local tool
	updater_requirements || true
	for tool in setpriv systemctl; do
		command -v "$tool" >/dev/null 2>&1 || printf 'missing: %s\n' "$tool"
	done
}

# prepare_edge_dirs: the account and directories the agent and Traefik share, made before Traefik first starts with the
# single-server file, so Docker never creates them as root. The agent owns its data and route directories; the access log
# directory belongs to the proxy user (65532) and the agent's group, which is how install-agent.sh and the agent set it up.
prepare_edge_dirs() {
	local data user=wcws-agent
	data="$(agent_data_dir)"
	if ! id -u "$user" >/dev/null 2>&1; then
		useradd --system --user-group --home-dir "$data" --no-create-home --shell /usr/sbin/nologin "$user" || return 1
	fi
	install -d -o "$user" -g "$user" -m 0750 "$data" "$data/traefik"
	install -d -o "$user" -g "$user" -m 0755 "$data/traefik/dynamic"
	install -d -o 65532 -g "$user" -m 0770 "$data/edge-access"
	chmod 2770 "$data/edge-access"
	if [ ! -e "$data/edge-access/access.log" ]; then
		install -o 65532 -g "$user" -m 0660 /dev/null "$data/edge-access/access.log"
	fi
}

# The image that places the route file when the updater may not write the agent's directory itself. It is the one image
# the local agent already uses for its own volume helpers, so a server that runs apps has it.
ROUTE_HELPER_IMAGE="busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"

# sync_control_route: put the control plane's route file next to the agent's route files. The agent only ever writes and
# removes names that start with wcws-app-, so it never touches this one. The temporary name ends in .new, which Traefik's
# file provider ignores, and the rename is atomic, so Traefik never reads half a file.
#
# The host updater runs under systemd with everything outside the install directory read-only (wcws-updater.service),
# and installations made before the unit named the agent's directory keep that unit until they are installed again. A
# write there fails with "Read-only file system". The Docker daemon is not under that restriction, so the same two steps
# run in a throwaway container with only the route file and the agent's route directory mounted, no network and no
# capability except the one that lets root write a directory another user owns.
sync_control_route() {
	local dir src="$INSTALL_DIR/traefik/dynamic.single-server.yml"
	dir="$(agent_data_dir)/traefik/dynamic"
	[ -f "$src" ] || return 1
	if install -m 0644 "$src" "$dir/.berth-control.yml.new" 2>/dev/null; then
		mv -f "$dir/.berth-control.yml.new" "$dir/berth-control.yml"
		return
	fi
	docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges:true \
		-v "$src:/src:ro" -v "$dir:/dst" "$ROUTE_HELPER_IMAGE" \
		sh -ec 'cp /src /dst/.berth-control.yml.new && chmod 0644 /dst/.berth-control.yml.new && mv -f /dst/.berth-control.yml.new /dst/berth-control.yml'
}

# agent_package_top: the top directory name of the agent package that belongs to the installed version and CPU.
agent_package_top() {
	printf 'berth-agent-%s-linux-%s\n' "$(tr -d '[:space:]' <"$INSTALL_DIR/VERSION")" "$(tr -d '[:space:]' <"$INSTALL_DIR/ARCH")"
}

# fetch_agent_package <work dir>: the agent package of the installed version, downloaded and verified by wcws-updater
# against the signed release manifest and the pinned release key (the same chain that installed the control plane). It ends
# up in <work dir>/<agent_package_top>.
fetch_agent_package() {
	local work="$1"
	rm -rf "$work"
	mkdir -p "$work"
	"$INSTALL_DIR/wcws-updater.sh" fetch-agent "$work" || return 1
	[ -f "$work/$(agent_package_top)/install-agent.sh" ]
}

# local_join_token: a single-use join token for this server's node on stdout (never a terminal), exit 10 when the node is
# already enrolled. Created inside the control plane container, so it works without a web session.
local_join_token() {
	compose exec -T control-plane wcws enroll-local --name "$(local_node_name)"
}

# local_node_status: "<state> <services>" for this server's node (see `wcws local-node-status`).
local_node_status() {
	compose exec -T control-plane wcws local-node-status --name "$(local_node_name)" 2>/dev/null
}

# wait_local_node_ready [seconds]: until the node is connected and its edge is prepared.
wait_local_node_ready() {
	local timeout="${1:-150}" waited=0 line
	while [ "$waited" -lt "$timeout" ]; do
		line="$(local_node_status || true)"
		[ "${line%% *}" != ready ] || return 0
		sleep 3
		waited=$((waited + 3))
	done
	return 1
}

# install_local_agent <package dir>: install the agent from the verified package, with the control plane's own proxy as its
# edge proxy (--external-edge). An existing identity is kept (install-agent.sh upgrades in place); otherwise the join token
# comes from the control plane through the environment, never a command line. Return 10 when the control plane already has a
# node of this name but this machine has no identity for it.
install_local_agent() {
	local pkg="$1" data token="" rc=0 args=()
	data="$(agent_data_dir)"
	if [ ! -f "$data/agent/agent.json" ]; then
		token="$(local_join_token)" || rc=$?
		[ "$rc" = 0 ] || return "$rc"
		[ -n "$token" ] || return 1
	fi
	args=(--runtime docker --yes --plain --external-edge "$SS_PROXY_CONTAINER" --prefix "$(agent_prefix)" --data-dir "$data")
	# A node that cannot build cannot deploy from git, which is the main reason to run apps on this server, so builds are on
	# by default here. They need git on the host: install it when apt can, otherwise go on without builds and say how to fix it.
	if ! command -v git >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
		DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git >/dev/null 2>&1 || true
	fi
	if command -v git >/dev/null 2>&1; then
		args+=(--enable-build)
	else
		ui_warn "git is not installed, so this node runs images but cannot build from git. Install git, then run: sudo berth apps enable"
	fi
	if [ "$(license_version "$pkg/LICENSE")" = "$(license_accepted_version "$INSTALL_DIR")" ]; then
		args+=(--accept-license)
	fi
	BERTH_JOIN_TOKEN="$token" bash "$pkg/install-agent.sh" "${args[@]}"
}

# ensure_local_agent_builds: the node agent of a single-server install must be able to build from git. The flag only counts
# at enrollment, so a node enrolled by 0.6.0 (which did not pass it) keeps builds off until its identity file says otherwise.
# This runs on every path, including "already installed", switches the setting on when git is present, restarts the agent so it
# reports the new capability, and says so. It does nothing when builds are on already or the machine has no git.
ensure_local_agent_builds() {
	local file fixed
	file="$(agent_data_dir)/agent/agent.json"
	[ -f "$file" ] || return 0
	[ "$(jq -r '.enableBuild // false' "$file" 2>/dev/null || true)" != true ] || return 0
	if ! command -v git >/dev/null 2>&1; then
		ui_warn "git is not installed, so this node runs images but cannot build from git. Install git, then run: sudo berth apps enable"
		return 0
	fi
	fixed="$(jq '.enableBuild = true' "$file" 2>/dev/null)" && [ -n "$fixed" ] || return 1
	# Written back into the same file (not replaced), so its owner and mode stay as the agent installer made them.
	printf '%s\n' "$fixed" >"$file"
	systemctl restart wcws-agent.service >/dev/null 2>&1 || true
	ui_ok "Turned on image builds for the node agent (it restarted)"
}
