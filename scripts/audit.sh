#!/usr/bin/env bash
# Dependency audit. Fails (exit 1) on any high or critical advisory in the production dependency
# tree, and fails closed (exit 2) when the advisory service cannot be reached.
# Dev tooling is audited separately and only reported (set WCWS_AUDIT_STRICT_DEV=1 to fail on it too).
#
#   scripts/audit.sh
set -uo pipefail
cd "$(dirname "$0")/.."

command -v pnpm >/dev/null || {
	echo "audit: pnpm is required" >&2
	exit 2
}

# pnpm audit exits 1 when it finds something and also when the registry is unreachable; the JSON
# body tells the two apart.
run_audit() { # run_audit <label> <pnpm audit args...>
	local label="$1" out status
	shift
	out="$(pnpm audit --json "$@" 2>&1)"
	status=$?
	if ! printf '%s' "$out" | node -e '
		let s = "";
		process.stdin.on("data", (d) => (s += d));
		process.stdin.on("end", () => {
			try {
				const v = JSON.parse(s).metadata?.vulnerabilities;
				process.exit(v ? 0 : 1);
			} catch {
				process.exit(1);
			}
		});'; then
		printf 'audit: %s: the advisory service did not return a usable answer (exit %s)\n' "$label" "$status" >&2
		printf '%s\n' "$out" | head -20 >&2
		return 2
	fi
	printf '%s' "$out" | node -e '
		let s = "";
		process.stdin.on("data", (d) => (s += d));
		process.stdin.on("end", () => {
			const v = JSON.parse(s).metadata.vulnerabilities;
			const label = process.argv[1];
			console.log(`audit: ${label}: critical=${v.critical} high=${v.high} moderate=${v.moderate} low=${v.low}`);
			process.exit(v.critical + v.high > 0 ? 1 : 0);
		});' "$label"
}

prod=0
run_audit "production" --prod || prod=$?
dev=0
run_audit "all (including dev tooling)" || dev=$?

if [ "$prod" -ne 0 ]; then
	echo "audit: FAILED, high or critical findings in production dependencies (run: pnpm audit --prod)" >&2
	exit "$prod"
fi
if [ "$dev" -ne 0 ] && [ "${WCWS_AUDIT_STRICT_DEV:-0}" = "1" ]; then
	echo "audit: FAILED, high or critical findings in dev tooling" >&2
	exit "$dev"
fi
[ "$dev" -ne 0 ] && echo "audit: warning, dev tooling has high or critical findings (not blocking)" >&2
echo "audit: ok"
