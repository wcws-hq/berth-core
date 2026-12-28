#!/usr/bin/env bash
# Release verification helpers shared by the host updater (wcws-updater.sh, via lib.sh) and the agent swap helper
# (deploy/agent/wcws-agent-swap.sh). Pure functions, no Docker. Source it, do not run it.
# The rules mirror packages/shared/src/release.ts and packages/crypto/src/release.ts.
# shellcheck shell=bash

# Strict semantic version (no build metadata, no leading v). Use unquoted on the right of =~.
# shellcheck disable=SC2034
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$'

# semver_cmp <a> <b>: prints -1, 0 or 1 (semver precedence). Both must match SEMVER_RE.
semver_cmp() {
	local a="$1" b="$2" ac bc ap="" bp="" i
	ac="${a%%-*}"
	bc="${b%%-*}"
	[[ "$a" != *-* ]] || ap="${a#*-}"
	[[ "$b" != *-* ]] || bp="${b#*-}"
	local -a an bn
	IFS=. read -r -a an <<<"$ac"
	IFS=. read -r -a bn <<<"$bc"
	for i in 0 1 2; do
		if [ "$((10#${an[$i]}))" -lt "$((10#${bn[$i]}))" ]; then
			echo -1
			return 0
		elif [ "$((10#${an[$i]}))" -gt "$((10#${bn[$i]}))" ]; then
			echo 1
			return 0
		fi
	done
	if [ -z "$ap" ] && [ -z "$bp" ]; then
		echo 0
		return 0
	elif [ -z "$ap" ]; then
		echo 1
		return 0
	elif [ -z "$bp" ]; then
		echo -1
		return 0
	fi
	local -a pa pb
	IFS=. read -r -a pa <<<"$ap"
	IFS=. read -r -a pb <<<"$bp"
	local n="${#pa[@]}" x y
	[ "${#pb[@]}" -le "$n" ] || n="${#pb[@]}"
	for ((i = 0; i < n; i++)); do
		x="${pa[$i]}"
		y="${pb[$i]}"
		[ "$x" != "$y" ] || continue
		if [[ "$x" =~ ^[0-9]+$ ]] && [[ "$y" =~ ^[0-9]+$ ]]; then
			if [ "$((10#$x))" -lt "$((10#$y))" ]; then echo -1; else echo 1; fi
		elif [[ "$x" =~ ^[0-9]+$ ]]; then
			echo -1
		elif [[ "$y" =~ ^[0-9]+$ ]]; then
			echo 1
		elif [[ "$x" < "$y" ]]; then
			echo -1
		else
			echo 1
		fi
		return 0
	done
	if [ "${#pa[@]}" -lt "${#pb[@]}" ]; then
		echo -1
	elif [ "${#pa[@]}" -gt "${#pb[@]}" ]; then
		echo 1
	else
		echo 0
	fi
}

sha256_of() { # sha256_of <file>: the hex digest
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	else
		shasum -a 256 "$1" | cut -d' ' -f1
	fi
}

file_size() { # file_size <file>: bytes
	wc -c <"$1" | tr -d '[:space:]'
}

# A fixed Ed25519 key, message and signature (the private key was discarded). If openssl verifies it the
# installed openssl can do what the updater needs; if it cannot, every real manifest would be refused.
SELFTEST_PUBKEY='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAx7zRIJGePtNKyaqGGQTlGloY+NXWroJK4FxRW7Fcwgc=
-----END PUBLIC KEY-----'
SELFTEST_SIG='eEjAE7E2xUvHPGFFLbODb9/z2j20bDLnZ9XDFMFEhES3SqFKHb7drJhO7WeYTyHkBif8TAunwVEpHv4dtn5uAg=='

# ed25519_verify <message file> <signature file (base64 text)> <public key pem file>: 0 only for a valid signature.
ed25519_verify() {
	local msg="$1" sigtext="$2" key="$3" raw
	raw="$(mktemp)"
	if ! openssl base64 -d -A -in "$sigtext" -out "$raw" 2>/dev/null || [ "$(file_size "$raw")" != 64 ]; then
		rm -f "$raw"
		return 1
	fi
	if openssl pkeyutl -verify -pubin -inkey "$key" -rawin -in "$msg" -sigfile "$raw" >/dev/null 2>&1; then
		rm -f "$raw"
		return 0
	fi
	rm -f "$raw"
	return 1
}

# verify_requirements [extra tool]...: prints one line per missing requirement and returns 1 when this host cannot
# verify releases (curl, jq, tar, openssl with Ed25519 and a SHA-256 tool, plus any extra tool named).
# shellcheck disable=SC2120 # the extra tools are optional
verify_requirements() {
	local missing=0 dir msg sig key tool
	for tool in jq tar openssl "$@"; do
		if ! command -v "$tool" >/dev/null 2>&1; then
			printf 'missing: %s\n' "$tool"
			missing=1
		fi
	done
	if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
		printf 'missing: sha256sum\n'
		missing=1
	fi
	if command -v openssl >/dev/null 2>&1; then
		dir="$(mktemp -d)"
		msg="$dir/msg"
		sig="$dir/sig"
		key="$dir/key.pem"
		printf 'wcws-updater-selftest\n' >"$msg"
		printf '%s\n' "$SELFTEST_SIG" >"$sig"
		printf '%s\n' "$SELFTEST_PUBKEY" >"$key"
		if ! ed25519_verify "$msg" "$sig" "$key"; then
			printf 'openssl cannot verify Ed25519 signatures (%s); OpenSSL 3.0 or newer is required\n' "$(openssl version 2>&1 | head -n 1)"
			missing=1
		fi
		rm -rf "$dir"
	fi
	[ "$missing" = 0 ]
}

# verify_manifest <manifest> <signature file> <key pem file>...: 0 when any key's block signed the manifest.
# A key file may hold several PEM blocks (rotation); each is tried on its own.
verify_manifest() {
	local manifest="$1" sig="$2" keyfile dir part i=0
	shift 2
	dir="$(mktemp -d)"
	for keyfile in "$@"; do
		[ -f "$keyfile" ] || continue
		i=$((i + 1))
		awk -v prefix="$dir/key-$i" '
			/-----BEGIN PUBLIC KEY-----/ { n++; inkey = 1 }
			inkey { print > (prefix "-" n ".pem") }
			/-----END PUBLIC KEY-----/ { inkey = 0 }
		' "$keyfile"
	done
	for part in "$dir"/key-*.pem; do
		[ -f "$part" ] || continue
		if ed25519_verify "$manifest" "$sig" "$part"; then
			rm -rf "$dir"
			return 0
		fi
	done
	rm -rf "$dir"
	return 1
}


# link_problem <verbose listing> <top directory>: prints the first symbolic link that is not safe, and prints nothing when
# every link is. A link is safe when its target is relative, resolves to a path inside the top directory, and nothing in
# the archive sits below any link (so extraction can never write through one). pnpm's node_modules layout is made of such
# links. Reads the GNU tar and BusyBox listing form, where a YYYY-MM-DD date comes before the name; a line it cannot
# read counts as unsafe.
link_problem() {
	awk -v top="$2" '
		function resolve(dir, target,   n, i, parts, depth) {
			n = split(dir "/" target, parts, "/")
			depth = 0
			for (i = 1; i <= n; i++) {
				if (parts[i] == "" || parts[i] == ".") continue
				if (parts[i] == "..") {
					if (depth == 0) return ""
					depth--
					continue
				}
				stack[++depth] = parts[i]
			}
			out = ""
			for (i = 1; i <= depth; i++) out = out (i > 1 ? "/" : "") stack[i]
			return out
		}
		function below_link(p) {
			while (sub(/\/[^\/]*$/, "", p)) if (p in is_link) return 1
			return 0
		}
		{ lines[NR] = $0 }
		END {
			for (i = 1; i <= NR; i++) {
				line = lines[i]
				type = substr(line, 1, 1)
				if (!match(line, /[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9](:[0-9][0-9])? /)) {
					# A link line that cannot be read is unsafe. A plain line in another listing form is fine when the
					# archive has no links at all (nothing can be stored beneath a link), so it is only held back here.
					if (type == "l") { print line; exit }
					if (unread == "") unread = line
					continue
				}
				rest = substr(line, RSTART + RLENGTH)
				if (type == "l") {
					k = index(rest, " -> ")
					if (k == 0) { print line; exit }
					name = substr(rest, 1, k - 1)
					target = substr(rest, k + 4)
					sub(/\/$/, "", name)
					dir = name
					if (!sub(/\/[^\/]*$/, "", dir)) dir = ""
					if (target == "" || substr(target, 1, 1) == "/") { print line; exit }
					res = resolve(dir, target)
					if (res == "" || (res != top && index(res, top "/") != 1)) { print line; exit }
					is_link[name] = 1
					nl++
					link_row[nl] = line
					link_name[nl] = name
					link_target[nl] = res
				} else {
					sub(/\/$/, "", rest)
					nn++
					entry_row[nn] = line
					entry_name[nn] = rest
				}
			}
			if (nl > 0 && unread != "") { print unread; exit }
			for (j = 1; j <= nn; j++) if (below_link(entry_name[j])) { print entry_row[j]; exit }
			for (j = 1; j <= nl; j++) {
				if (below_link(link_name[j]) || below_link(link_target[j])) { print link_row[j]; exit }
			}
		}' "$1"
}

# package_problem <tarball> <top directory> <scratch dir>: prints why the archive must not be extracted, prints nothing
# when it is acceptable: only plain files, directories and safe relative links (see link_problem), all inside the one top
# directory, no absolute or `..` paths.
package_problem() {
	local tarball="$1" top="$2" scratch="$3" bad
	if ! tar -tzvf "$tarball" >"$scratch/list-verbose.txt" 2>/dev/null || ! tar -tzf "$tarball" >"$scratch/list.txt" 2>/dev/null; then
		printf 'the archive cannot be read\n'
		return 0
	fi
	bad="$(awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d" && t != "l") { print; exit } }' "$scratch/list-verbose.txt")"
	if [ -n "$bad" ]; then
		printf 'the package contains a special file (%s)\n' "$bad"
		return 0
	fi
	bad="$(link_problem "$scratch/list-verbose.txt" "$top")"
	if [ -n "$bad" ]; then
		printf 'the package contains a link that is not safe (%s)\n' "$bad"
		return 0
	fi
	bad="$(awk -v top="$top" '
		$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ || !($0 == top "/" || index($0, top "/") == 1) { print; exit }' "$scratch/list.txt")"
	if [ -n "$bad" ]; then
		printf 'the package has an unexpected path (%s)\n' "$bad"
	fi
	return 0
}

# Licence acceptance. The release ships LICENSE with a "Licence-Version: N" line. Accepting it (the installer prompt, or
# --accept-license) writes <install dir>/license-accepted; an update whose licence version differs asks again.

# license_version <LICENSE file>: the Licence-Version value, empty when there is none.
license_version() {
	sed -n 's/^Licence-Version:[[:space:]]*//p' "$1" 2>/dev/null | head -n 1 | tr -d '[:space:]' || true
}

# license_accepted_version <install dir>: the version recorded at acceptance, empty when none.
license_accepted_version() {
	sed -n 's/^version=//p' "$1/license-accepted" 2>/dev/null | head -n 1 || true
}

# license_record <install dir> <LICENSE file>: write the acceptance record (version, time, who, SHA-256 of the text).
license_record() {
	local dir="$1" file="$2" tmp
	tmp="$(mktemp "$dir/.license-accepted.XXXXXX")"
	{
		printf 'version=%s\n' "$(license_version "$file")"
		printf 'accepted_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
		printf 'accepted_by=%s\n' "${SUDO_USER:-$(id -un 2>/dev/null || echo unknown)}"
		printf 'sha256=%s\n' "$(sha256_of "$file")"
	} >"$tmp"
	chmod 0644 "$tmp"
	mv -f "$tmp" "$dir/license-accepted"
}

