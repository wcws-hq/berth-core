#!/usr/bin/env bash
# Build the control plane release on a workstation (Mac or Linux with Docker + buildx).
#
#   scripts/package.sh                  amd64 (the default)  -> dist-release/berth-control-<version>-linux-amd64.tar.gz
#   scripts/package.sh --arch arm64     arm64 only
#   scripts/package.sh --arch all       both (BERTH_ARCH=all does the same)
#   WCWS_RELEASE_VERSION=1.2.3 scripts/package.sh                 (default: version in package.json)
#   WCWS_RELEASE_KEY=/path/to/wcws-release.key scripts/package.sh (also writes the signed manifest, see below)
#   BERTH_RELEASE_BASE_URL=https://github.com/OWNER/REPO/releases/latest/download BERTH_GET_URL=https://get.example.com \
#     scripts/package.sh                                          (fills the URLs into the published install scripts)
#
# amd64 is the default because that is what most servers are and it is the build the repository was proven on. A build for
# the other architecture runs under emulation on a workstation of the first one (an Apple Silicon Mac builds arm64
# natively and amd64 emulated, a few minutes slower), so each architecture is its own run or one `--arch all`.
#
# Each architecture holds three images (control plane built here, Postgres and Traefik pulled by digest), saved for the
# target platform, so the server never pulls or builds anything. The control plane code in the image is minified with no
# source maps, and scripts/verify-release-contents.sh refuses an image or tarball that carries source, maps, tests, .env
# files or keys. Output in dist-release/ (the files you publish): install, agent (the bootstrap scripts), release.json and
# release.json.sig (amd64), release-arm64.json and .sig (arm64), the tarballs and their .sha256. Re-running replaces
# the output of the same version.
set -euo pipefail
# Same file modes whatever the caller's umask, and no AppleDouble (._*) files from macOS tar.
umask 022
export COPYFILE_DISABLE=1
cd "$(dirname "$0")/.."
ROOT="$PWD"

# Pinned by multi-arch index digest. Bump deliberately; keep the tags in deploy/docker-compose.prod.yml in step.
POSTGRES_PIN="postgres:17-alpine@sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7"
TRAEFIK_PIN="traefik:v3.7.19@sha256:aa942a00bce033c909bf1f7e861d93761be4b31a035f10d2410d33e38a8f41cf"
POSTGRES_TAG="wcws-local/postgres:17-alpine"
TRAEFIK_TAG="wcws-local/traefik:v3.7.19"
# Fixed timestamp for the archive so the same inputs give the same tarball layout and file times.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1767225600}"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() {
	printf 'package: %s\n' "$*" >&2
	exit 1
}

ARCH_ARG="${BERTH_ARCH:-amd64}"
while [ $# -gt 0 ]; do
	case "$1" in
	--arch)
		[ $# -ge 2 ] || die "--arch needs amd64, arm64 or all"
		ARCH_ARG="$2"
		shift 2
		;;
	-h | --help)
		sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) die "unknown option: $1" ;;
	esac
done
case "$ARCH_ARG" in
amd64 | arm64) ARCHES="$ARCH_ARG" ;;
all) ARCHES="amd64 arm64" ;;
*) die "--arch must be amd64, arm64 or all (got '$ARCH_ARG')" ;;
esac

command -v docker >/dev/null || die "docker is required"
docker buildx version >/dev/null 2>&1 || die "docker buildx is required"
docker info >/dev/null 2>&1 || die "the Docker daemon is not running"
command -v node >/dev/null || die "node is required (reads the version from package.json)"
# shellcheck source=release-publish.sh
. "$ROOT/scripts/release-publish.sh"
release_preflight || die "the release key is not usable"

VERSION="${WCWS_RELEASE_VERSION:-$(node -p "require('./package.json').version")}"
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "invalid version '$VERSION'"
for licence_file in LICENSE NOTICE THIRD_PARTY_NOTICES.md; do
	[ -f "$licence_file" ] || die "$licence_file is missing; every release ships the licence texts"
done
grep -q '^Licence-Version:' LICENSE || die "LICENSE has no Licence-Version line (the installer records which version was accepted)"
IMAGE="wcws/control-plane:$VERSION"
NAME="berth-control-$VERSION"
OUT="$ROOT/dist-release"

grep -qF "image: $POSTGRES_TAG" deploy/docker-compose.prod.yml || die "deploy/docker-compose.prod.yml does not use $POSTGRES_TAG"
grep -qF "image: $TRAEFIK_TAG" deploy/docker-compose.prod.yml || die "deploy/docker-compose.prod.yml does not use $TRAEFIK_TAG"
# shellcheck disable=SC2016
grep -qF 'image: wcws/control-plane:${WCWS_VERSION' deploy/docker-compose.prod.yml || die "deploy/docker-compose.prod.yml does not use wcws/control-plane"

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

SMOKE_JS='
const fs = require("node:fs");
const fail = (m) => { console.error("image check: " + m); process.exit(1); };
if (process.getuid() === 0) fail("running as root");
try { fs.writeFileSync("/app/probe", "x"); fail("/app is writable"); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") fail("unexpected error writing /app: " + e.code); }
try { fs.writeFileSync("/usr/probe", "x"); fail("/usr is writable"); } catch (e) { if (e.code !== "EROFS" && e.code !== "EACCES") fail("unexpected error writing /usr: " + e.code); }
fs.writeFileSync("/tmp/probe", "x");
for (const f of ["/app/apps/api/dist/main.mjs", "/app/apps/cli/dist/main.mjs", "/app/apps/web/dist/index.html", "/app/packages/db/drizzle/meta/_journal.json", "/app/LICENSE"]) if (!fs.existsSync(f)) fail("missing " + f);
'

# package_arch <amd64|arm64>: build, check, stage and archive one architecture.
package_arch() {
	local arch="$1" platform="linux/$1" stage tarball manifest image_user pg_dump_version image_label want_arch found
	stage="$OUT/.stage/$arch/$NAME"
	tarball="$NAME-linux-$arch.tar.gz"
	manifest=release.json
	[ "$arch" = amd64 ] || manifest="release-$arch.json"

	say "Building $IMAGE for $platform"
	docker buildx build --platform "$platform" \
		--file deploy/Dockerfile.control-plane \
		--build-arg "WCWS_VERSION=$VERSION" \
		--provenance=false --sbom=false \
		--tag "$IMAGE" --load .

	pull_pinned() { # pull_pinned <pinned ref> <local tag>
		say "Pulling $1 for $platform"
		docker pull --quiet --platform "$platform" "$1" >/dev/null
		docker tag "$1" "$2"
	}
	pull_pinned "$POSTGRES_PIN" "$POSTGRES_TAG"
	pull_pinned "$TRAEFIK_PIN" "$TRAEFIK_TAG"

	want_arch="$arch"
	for image in "$IMAGE" "$POSTGRES_TAG" "$TRAEFIK_TAG"; do
		# With the containerd image store a tag can hold several platforms; ask for the one we ship (Docker 28+).
		found="$(docker image inspect --platform "$platform" --format '{{.Architecture}}' "$image" 2>/dev/null ||
			docker image inspect --format '{{.Architecture}}' "$image")"
		[ "$found" = "$want_arch" ] || die "$image is $found, expected $want_arch"
	done

	# The control plane image must be able to do what the compose file asks of it: run as an unprivileged user on a
	# read-only root filesystem with every capability dropped, with pg_dump of the Postgres major version we ship.
	say "Verifying $IMAGE (non-root, read-only root filesystem, pg_dump, bundles)"
	image_user="$(docker image inspect --format '{{.Config.User}}' "$IMAGE")"
	case "$image_user" in
	"" | 0 | root | 0:* | root:*) die "$IMAGE runs as '${image_user:-root}'; it must set a non-root USER" ;;
	esac
	docker run --rm --platform "$platform" --read-only --tmpfs /tmp:mode=1777,noexec,nosuid \
		--cap-drop ALL --security-opt no-new-privileges:true --network none --entrypoint node \
		"$IMAGE" -e "$SMOKE_JS" || die "$IMAGE failed the non-root / read-only root filesystem check"
	for bundle in api cli; do
		docker run --rm --platform "$platform" --read-only --tmpfs /tmp --cap-drop ALL --network none \
			--entrypoint node "$IMAGE" --check "/app/apps/$bundle/dist/main.mjs" || die "the $bundle bundle does not parse in $IMAGE"
	done
	# The parse check above only sees the loader. This runs the compiled bytecode: it fails if the bytecode does not
	# load on this image's Node binary.
	docker run --rm --platform "$platform" --read-only --tmpfs /tmp --cap-drop ALL --network none \
		--entrypoint node "$IMAGE" /app/apps/cli/dist/main.mjs --help 2>&1 | grep -q "Berth" || die "the compiled CLI does not run in $IMAGE"
	pg_dump_version="$(docker run --rm --platform "$platform" --network none --entrypoint /usr/bin/pg_dump "$IMAGE" --version 2>&1)" ||
		die "pg_dump is missing from $IMAGE (platform backups need it): $pg_dump_version"
	case "$pg_dump_version" in
	*"(PostgreSQL) 17."*) ;;
	*) die "pg_dump in $IMAGE is '$pg_dump_version', expected PostgreSQL 17 to match $POSTGRES_PIN" ;;
	esac
	image_label="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$IMAGE")"
	[ "$image_label" = "$VERSION" ] || die "$IMAGE carries version label '$image_label', expected $VERSION"

	say "Writing $stage"
	rm -rf "${OUT:?}/.stage/$arch" "${OUT:?}/$tarball" "${OUT:?}/$tarball.sha256"
	mkdir -p "$stage/traefik" "$stage/systemd"
	# --platform makes `save` export only the requested variant of a multi-platform image (Docker 28+).
	if ! docker save --platform "$platform" --output "$stage/images.tar" "$IMAGE" "$POSTGRES_TAG" "$TRAEFIK_TAG" 2>/dev/null; then
		docker save --output "$stage/images.tar" "$IMAGE" "$POSTGRES_TAG" "$TRAEFIK_TAG"
	fi
	say "Checking the image holds no source, maps, tests, .env files or keys"
	scripts/verify-release-contents.sh image "$stage/images.tar" || die "the control plane image contains files that must not ship"

	cp deploy/docker-compose.prod.yml "$stage/docker-compose.prod.yml"
	cp deploy/traefik/dynamic.yml "$stage/traefik/dynamic.yml"
	cp deploy/docker-compose.single-server.yml "$stage/docker-compose.single-server.yml"
	cp deploy/traefik/dynamic.single-server.yml "$stage/traefik/dynamic.single-server.yml"
	cp deploy/.env.prod.example "$stage/.env.example"
	cp deploy/release/install.sh deploy/release/upgrade.sh deploy/release/backup-db.sh deploy/release/wcws-updater.sh \
		deploy/release/berth.sh deploy/release/uninstall.sh deploy/release/lib.sh deploy/release/verify.sh deploy/release/README.md "$stage/"
	cp scripts/installer/ui.sh "$stage/ui.sh"
	cp LICENSE NOTICE "$stage/"
	# Use the exact inventory generated in the target architecture's frozen install.
	docker run --rm --platform "$platform" --read-only --cap-drop ALL --network none \
		--entrypoint cat "$IMAGE" /app/THIRD_PARTY_NOTICES.md >"$stage/THIRD_PARTY_NOTICES.md"
	grep -qx '## Installed dependency notices' "$stage/THIRD_PARTY_NOTICES.md" || die "missing dependency notices"
	cp deploy/release/systemd/* "$stage/systemd/"
	cp deploy/release-public-key.pem "$stage/release-public-key.pem"
	printf '%s\n' "$VERSION" >"$stage/VERSION"
	printf '%s\n' "$arch" >"$stage/ARCH"
	chmod 0755 "$stage/install.sh" "$stage/upgrade.sh" "$stage/backup-db.sh" "$stage/wcws-updater.sh" "$stage/berth.sh" "$stage/uninstall.sh"
	chmod 0644 "$stage/images.tar" "$stage/lib.sh" "$stage/ui.sh" "$stage/verify.sh" "$stage/README.md" "$stage/VERSION" "$stage/ARCH" \
		"$stage/LICENSE" "$stage/NOTICE" "$stage/THIRD_PARTY_NOTICES.md" "$stage/.env.example" \
		"$stage/docker-compose.prod.yml" "$stage/docker-compose.single-server.yml" "$stage/traefik/dynamic.yml" \
		"$stage/traefik/dynamic.single-server.yml" "$stage/release-public-key.pem" "$stage"/systemd/*

	say "Writing SHA256SUMS"
	(
		cd "$stage"
		FILES="$(find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
		while IFS= read -r f; do
			sha256_of "$f"
		done <<<"$FILES" >SHA256SUMS
		chmod 0644 SHA256SUMS
	)

	say "Creating $tarball"
	local stamp tar_bin list
	stamp="$(date -u -r "$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S 2>/dev/null || date -u -d "@$SOURCE_DATE_EPOCH" +%Y%m%d%H%M.%S)"
	find "$stage" -type d -exec chmod 0755 {} +
	find "$stage" -type f -perm -u+x -exec chmod 0755 {} +
	find "$stage" -type f ! -perm -u+x -exec chmod 0644 {} +
	find "$stage" -exec touch -h -t "$stamp" {} +
	tar_bin="$(command -v /usr/bin/tar || command -v tar)"
	list="$(mktemp)"
	(cd "$OUT/.stage/$arch" && find "$NAME" | LC_ALL=C sort) >"$list"
	if "$tar_bin" --version 2>/dev/null | grep -q 'GNU tar'; then
		OWNER_FLAGS=(--owner=0 --group=0 --numeric-owner --no-recursion)
	else
		# bsdtar on macOS would otherwise add Apple extended attributes, which GNU tar on the server warns about.
		OWNER_FLAGS=(--uid 0 --gid 0 --numeric-owner -n --no-xattrs --no-mac-metadata)
	fi
	"$tar_bin" -C "$OUT/.stage/$arch" "${OWNER_FLAGS[@]}" -cf - -T "$list" | gzip -n -9 >"$OUT/$tarball"
	rm -f "$list"
	(cd "$OUT" && sha256_of "$tarball" >"$tarball.sha256")
	scripts/verify-release-contents.sh control "$OUT/$tarball" || die "the control plane package contains files that must not ship"

	say "Done ($arch)"
	printf '  %s\n  %s\n' "$OUT/$tarball" "$OUT/$tarball.sha256"
	du -h "$OUT/$tarball" | cut -f1 | sed 's/^/  size /'

	# The signed manifest, so the artifact can be published and installed by the updater (docs/RELEASING.md). Without
	# WCWS_RELEASE_KEY only an UNSIGNED manifest is written and installations refuse it.
	release_publish control "$OUT/$tarball" "$VERSION" "$manifest"
}

mkdir -p "$OUT"
for arch in $ARCHES; do
	package_arch "$arch"
done

say "Writing the install scripts"
scripts/installer/render.sh "$OUT"
