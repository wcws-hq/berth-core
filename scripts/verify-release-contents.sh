#!/usr/bin/env bash
# Fail when a release artifact carries something that must never ship: source files, source maps, repository metadata,
# .env files, private keys, tests and fixtures, docs and scripts that are not part of the release.
#
#   scripts/verify-release-contents.sh image   <images.tar>                    the saved control plane image (docker save)
#   scripts/verify-release-contents.sh control <berth-control-<v>-linux-<arch>.tar.gz>
#   scripts/verify-release-contents.sh agent   <berth-agent-<v>-linux-<arch>.tar.gz>
#
# `image` looks at the wcws/control-plane image only (the Postgres and Traefik images are upstream's): under /app
# only the built bundles, the web dist, the SQL migrations, production node_modules and the licence files may exist.
# `control` and `agent` check every path of the tarball against an allowlist of what the package is supposed to contain,
# then apply the same content rules. scripts/package.sh and scripts/package-agent.sh call this on what they build.
# Third-party code in node_modules may carry .d.ts declaration files; real .ts sources, .map files, .git and .env are
# refused there as well.
set -euo pipefail

die() {
	printf 'verify-release-contents: %s\n' "$*" >&2
	exit 2
}

[ $# -eq 2 ] || die "usage: $0 image|control|agent <file>"
MODE="$1"
FILE="$2"
[ -f "$FILE" ] || die "no such file: $FILE"
TAR="$(command -v tar)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0

violation() {
	printf '  not allowed: %s\n' "$*" >&2
	FAILED=$((FAILED + 1))
}

# check_paths <label> [image]: read relative paths on stdin (one per line) and report every one that breaks a rule.
# With "image" the full rule set applies under app/ only; the Debian and Node.js base layers just get the checks for
# repository metadata, .env files and private key files.
check_paths() {
	local label="$1" scope="${2:-all}"
	awk -v label="$label" -v scope="$scope" '
		function bad(p, why) { printf "%s: %s (%s)\n", label, p, why }
		{
			p = $0
			sub(/\/$/, "", p)
			if (p == "" || p == ".") next
			n = split(p, parts, "/")
			base = parts[n]
			third = (p ~ /(^|\/)node_modules\//)
			full = (scope != "image" || p ~ /^app(\/|$)/)
			if (p ~ /(^|\/)\.git(\/|$)/ || base == ".gitmodules") { bad(p, "repository metadata"); next }
			if (base ~ /^\.env/ && base != ".env.example") { bad(p, "environment file"); next }
			if (base ~ /^id_(rsa|dsa|ecdsa|ed25519)$/ || base ~ /\.(p12|pfx)$/ || (full && base ~ /\.(key|keystore|jks)$/)) { bad(p, "private key file"); next }
			if (!full) next
			if (base ~ /\.pem$/ && !third && base != "release-public-key.pem") { bad(p, "key or certificate file"); next }
			if (base ~ /\.map$/) { bad(p, "source map"); next }
			if (!third && base ~ /\.(ts|tsx|mts|cts)$/ && base !~ /\.d\.(ts|mts|cts)$/) { bad(p, "TypeScript source"); next }
			if (!third) {
				if (base ~ /\.(test|spec)\.[A-Za-z]+$/) { bad(p, "test file"); next }
				if (p ~ /(^|\/)(__tests__|__mocks__|__fixtures__|fixtures|tests?|e2e|\.github|docs|scripts)(\/|$)/) { bad(p, "tests, docs or scripts"); next }
				if (base ~ /^(tsconfig.*\.json|biome\.json|knip\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.dockerignore|\.gitignore|\.nvmrc|\.npmrc)$/ || base ~ /^Dockerfile/) { bad(p, "repository metadata"); next }
			}
		}'
}

# scan_tree <dir>: content checks on extracted files.
scan_tree() {
	local dir="$1" hit
	hit="$(grep -rIlE -- '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----' "$dir" 2>/dev/null | sed "s|^$dir/||" || true)"
	if [ -n "$hit" ]; then
		# A marker in a message or in library code is not a key: only a base64 body after it is. The body is either on
		# the next line (plain files) or on the same line behind a literal \n escape (strings inside minified JavaScript).
		while IFS= read -r line; do
			if grep -A1 -E -- '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----' "$dir/$line" 2>/dev/null | grep -qE '^[A-Za-z0-9+/=]{40,}$' ||
				grep -qE -- '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----(\\r)?(\\n)?[A-Za-z0-9+/=]{40,}' "$dir/$line" 2>/dev/null; then
				violation "$line: contains a private key"
			fi
		done <<<"$hit"
	fi
	hit="$(grep -rlE --include='*.mjs' --include='*.js' --include='*.cjs' -- '^//# sourceMappingURL=' "$dir" 2>/dev/null | grep -v '/node_modules/' | sed "s|^$dir/||" || true)"
	if [ -n "$hit" ]; then
		while IFS= read -r line; do violation "$line: refers to a source map"; done <<<"$hit"
	fi
}

report() { # report <paths-checker output file>: turn lines into violations
	local line
	while IFS= read -r line; do violation "$line"; done <"$1"
}

verify_image() {
	local layers=""
	"$TAR" -xf "$FILE" -C "$WORK" || die "cannot read $FILE as a docker save archive"
	[ -f "$WORK/manifest.json" ] || die "$FILE has no manifest.json (not a docker save archive)"
	layers="$(node -e '
		const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
		const entry = m.find((e) => (e.RepoTags || []).some((t) => t.startsWith("wcws/control-plane:")));
		if (!entry) { console.error("no wcws/control-plane image in the archive"); process.exit(1); }
		console.log(entry.Layers.join("\n"));
	' "$WORK/manifest.json")" || die "the archive does not hold the control plane image"
	mkdir "$WORK/rootfs"
	local layer found=0
	while IFS= read -r layer; do
		[ -f "$WORK/$layer" ] || die "layer $layer is missing from the archive"
		"$TAR" -tf "$WORK/$layer" 2>/dev/null | sed 's|^\./||' | check_paths image image >"$WORK/paths.out"
		report "$WORK/paths.out"
		# Only /app is ours; the base layers are Debian and Node.js. Pull it out for the allowlist and content checks.
		"$TAR" -xf "$WORK/$layer" -C "$WORK/rootfs" app 2>/dev/null && found=1 || true
	done <<<"$layers"
	[ "$found" = 1 ] || die "no /app directory in the control plane image"
	# Allowlist under /app.
	local path
	while IFS= read -r path; do
		case "$path" in
		app | app/node_modules | app/node_modules/* | app/apps | app/apps/api | app/apps/api/dist | app/apps/api/dist/main.mjs | app/apps/api/dist/main.jsc | \
			app/apps/cli | app/apps/cli/dist | app/apps/cli/dist/main.mjs | app/apps/cli/dist/main.jsc | app/apps/web | app/apps/web/dist | app/apps/web/dist/* | \
			app/packages | app/packages/db | app/packages/db/drizzle | app/packages/db/drizzle/*.sql | \
			app/packages/db/drizzle/meta | app/packages/db/drizzle/meta/*.json | \
			app/release-public-key.pem | app/LICENSE | app/NOTICE | app/THIRD_PARTY_NOTICES.md) ;;
		*) violation "$path (outside the allowlist for /app)" ;;
		esac
	done < <(cd "$WORK/rootfs" && find app | LC_ALL=C sort)
	scan_tree "$WORK/rootfs/app"
}

# The top level of a package tarball, with the top directory stripped: what may exist at all.
verify_control() {
	local top path
	"$TAR" -tzf "$FILE" >"$WORK/list.txt" || die "cannot read $FILE"
	top="$(head -n 1 "$WORK/list.txt" | cut -d/ -f1)"
	[ -n "$top" ] || die "$FILE is empty"
	sed "s|^$top/\{0,1\}||; s|/\$||" "$WORK/list.txt" | sed '/^$/d' >"$WORK/paths.txt"
	check_paths control <"$WORK/paths.txt" >"$WORK/paths.out"
	report "$WORK/paths.out"
	while IFS= read -r path; do
		case "$path" in
		install.sh | upgrade.sh | backup-db.sh | wcws-updater.sh | berth.sh | uninstall.sh | lib.sh | ui.sh | verify.sh | \
			images.tar | docker-compose.prod.yml | docker-compose.single-server.yml | .env.example | README.md | LICENSE | NOTICE | \
			THIRD_PARTY_NOTICES.md | VERSION | ARCH | SHA256SUMS | release-public-key.pem | traefik | traefik/dynamic.yml | \
			traefik/dynamic.single-server.yml | systemd | systemd/*) ;;
		*) violation "$path (not part of the control plane package)" ;;
		esac
	done <"$WORK/paths.txt"
	for path in install.sh upgrade.sh images.tar docker-compose.prod.yml docker-compose.single-server.yml traefik/dynamic.single-server.yml LICENSE NOTICE THIRD_PARTY_NOTICES.md VERSION ARCH SHA256SUMS ui.sh; do
		grep -qx "$path" "$WORK/paths.txt" || violation "$path is missing from the package"
	done
	mkdir "$WORK/x"
	"$TAR" -xzf "$FILE" -C "$WORK/x" --exclude "$top/images.tar" || die "cannot extract $FILE"
	scan_tree "$WORK/x"
}

verify_agent() {
	local top path
	"$TAR" -tzf "$FILE" >"$WORK/list.txt" || die "cannot read $FILE"
	top="$(head -n 1 "$WORK/list.txt" | cut -d/ -f1)"
	[ -n "$top" ] || die "$FILE is empty"
	sed "s|^$top/\{0,1\}||; s|/\$||" "$WORK/list.txt" | sed '/^$/d' >"$WORK/paths.txt"
	check_paths agent <"$WORK/paths.txt" >"$WORK/paths.out"
	report "$WORK/paths.out"
	while IFS= read -r path; do
		case "$path" in
		install-agent.sh | uninstall-agent.sh | wcws-agent-swap.sh | wcws-agent.service | wcws-agent-swap.path | wcws-agent-swap.service | \
			verify.sh | ui.sh | release-public-key.pem | README.md | LICENSE | NOTICE | THIRD_PARTY_NOTICES.md | VERSION | ARCH | NODE-VERSION | SHA256SUMS | \
			node | node/bin | node/bin/node | node/LICENSE | app | app/main.mjs | app/node_modules | app/node_modules/*) ;;
		*) violation "$path (not part of the agent package)" ;;
		esac
	done <"$WORK/paths.txt"
	for path in install-agent.sh app/main.mjs node/bin/node LICENSE NOTICE THIRD_PARTY_NOTICES.md VERSION ARCH SHA256SUMS ui.sh; do
		grep -qx "$path" "$WORK/paths.txt" || violation "$path is missing from the package"
	done
	mkdir "$WORK/x"
	"$TAR" -xzf "$FILE" -C "$WORK/x" --exclude "$top/node/bin/node" || die "cannot extract $FILE"
	scan_tree "$WORK/x"
}

case "$MODE" in
image) verify_image ;;
control) verify_control ;;
agent) verify_agent ;;
*) die "unknown mode '$MODE' (image, control or agent)" ;;
esac

if [ "$FAILED" -gt 0 ]; then
	printf 'verify-release-contents: %s FAILED: %s problem(s) in %s\n' "$MODE" "$FAILED" "$FILE" >&2
	exit 1
fi
printf 'verify-release-contents: %s ok (%s)\n' "$MODE" "$(basename "$FILE")"
