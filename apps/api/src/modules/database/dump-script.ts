import { DUMP_PART_MAX_BYTES } from "@wcws/shared";

const MIB = 1024 * 1024;
/** One megabyte blocks, so the part size is a whole number of blocks for `dd`. */
const PART_BLOCKS = DUMP_PART_MAX_BYTES / MIB;

/**
 * The script an operator runs on the old server: it reads a dump from standard input and sends it to Berth in parts,
 * so a proxy that caps the size of one request is no obstacle and a dropped connection costs one part, not the whole
 * dump. Plain POSIX `sh` with `curl`, `dd`, `mktemp` and `sed`. The token is read from the environment and handed to
 * curl through a config stream, so it never appears in a process list. Nothing here is specific to one dump: the
 * upload address is the argument.
 */
export const DUMP_UPLOAD_SCRIPT = `#!/bin/sh
# Sends a database dump from standard input to Berth, in parts.
#   <dump command> | BERTH_UPLOAD_TOKEN=<token> sh berth-upload.sh <upload address>
set -eu

url="\${1:-}"
token="\${BERTH_UPLOAD_TOKEN:-}"
if [ -z "$url" ] || [ -z "$token" ]; then
	echo "usage: <dump command> | BERTH_UPLOAD_TOKEN=<token> sh berth-upload.sh <upload address>" >&2
	exit 2
fi
for tool in curl dd mktemp sed; do
	command -v "$tool" >/dev/null 2>&1 || { echo "berth-upload: $tool is required" >&2; exit 1; }
done
if [ -t 0 ]; then
	echo "berth-upload: pipe the dump into this script, for example: pg_dump ... | sh berth-upload.sh ..." >&2
	exit 2
fi

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
trap 'exit 130' INT TERM
part="$dir/part"
reply="$dir/reply"

# A full block per read keeps every part at its full size. Where dd lacks that flag a part can come out smaller,
# which costs more requests and never loses data.
if dd if=/dev/null of=/dev/null iflag=fullblock 2>/dev/null; then
	read_part() { dd of="$part" bs=1048576 count=${PART_BLOCKS} iflag=fullblock 2>/dev/null; }
else
	read_part() { dd of="$part" bs=1048576 count=${PART_BLOCKS} 2>/dev/null; }
fi

# call <curl arguments>: one request with the token; sets $code to the HTTP status (000 when no answer came).
call() {
	code="$(printf 'header = "Authorization: Bearer %s"\\n' "$token" \\
		| curl --config - --silent --show-error --output "$reply" --write-out '%{http_code}' "$@")" || code=000
}
received() { sed -n 's/.*"received":\\([0-9][0-9]*\\).*/\\1/p' "$reply" 2>/dev/null; }
message() { sed -n 's/.*"error":"\\([^"]*\\)".*/\\1/p' "$reply" 2>/dev/null; }
give_up() {
	echo "berth-upload: $1 (HTTP $code) $(message)" >&2
	exit 1
}

offset=0
while :; do
	read_part
	size="$(wc -c <"$part" | tr -d ' ')"
	[ "$size" -gt 0 ] || break
	next=$((offset + size))
	try=1
	while :; do
		call --upload-file "$part" --header 'Content-Type: application/octet-stream' "$url?offset=$offset"
		[ "$code" = 200 ] && break
		# The part arrived but its answer was lost: Berth already counts it.
		[ "$code" = 409 ] && [ "$(received)" = "$next" ] && break
		case "$code" in
			000 | 409 | 429 | 5??) ;;
			*) give_up "Berth refused the upload" ;;
		esac
		[ "$try" -lt 6 ] || give_up "the upload kept failing"
		sleep $((try * 3))
		try=$((try + 1))
	done
	offset=$next
	echo "berth-upload: $offset bytes sent" >&2
done
[ "$offset" -gt 0 ] || { echo "berth-upload: nothing arrived on standard input" >&2; exit 1; }

# Berth reads the whole dump once to check it. A proxy may cut that answer short; asking again is safe.
try=1
while :; do
	call --request POST "$url/complete"
	[ "$code" = 200 ] && break
	case "$code" in
		000 | 409 | 429 | 5??) ;;
		*) give_up "Berth refused the dump" ;;
	esac
	[ "$try" -lt 40 ] || give_up "Berth did not confirm the dump"
	sleep 5
	try=$((try + 1))
done
echo "berth-upload: done, $offset bytes. Open the database in Berth and start the import." >&2
`;
