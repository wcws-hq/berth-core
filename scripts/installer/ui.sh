#!/usr/bin/env bash
# Terminal UI helpers shared by the Berth installers (control plane and node agent). Source it, do not run it.
# Works with bash 3.2 and newer and needs nothing but coreutils: no tput, no gum, no network.
#
#   . ui.sh
#   ui_init                      # decide colour, Unicode, prompts; honours UI_PLAIN=1, NO_COLOR, TERM=dumb, no tty
#   ui_banner "Title" "tagline"
#   ui_section "1. Preflight"
#   ui_check ok|warn|fail|skip "Label" "value" ["hint"]
#   ui_run "Loading images" docker load -i images.tar     # spinner on a tty, output kept in the log file
#   ui_ask VAR "Prompt" "default" validator "what is expected"   ui_secret VAR "Prompt"   ui_confirm "Question?" y|n
#   ui_box "Title" "line" "line" ...
#
# Every command run through ui_run, and every message, is appended to $UI_LOG (set it with ui_log_set; until then a
# temporary file collects it). If `gum` is installed and a terminal is attached it draws the prompts; it is never
# required and never downloaded.
# shellcheck shell=bash

UI_PRODUCT="${UI_PRODUCT:-Berth}"
UI_YES="${UI_YES:-0}"
UI_PLAIN="${UI_PLAIN:-0}"
UI_LOG="${UI_LOG:-}"
UI_COLOR=0
UI_UNICODE=0
UI_TTY_OUT=0
UI_IN=""
UI_GUM=0
UI_WIDTH=78
UI_SPIN_PID=""

ui_init() {
	UI_TTY_OUT=0
	[ -t 1 ] && [ -t 2 ] && UI_TTY_OUT=1
	UI_COLOR=0
	if [ "$UI_PLAIN" != 1 ] && [ "$UI_TTY_OUT" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
		UI_COLOR=1
	fi
	UI_UNICODE=0
	if [ "$UI_PLAIN" != 1 ] && [ "$UI_TTY_OUT" = 1 ] && [ "${TERM:-dumb}" != linux ]; then
		case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
		*[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) UI_UNICODE=1 ;;
		esac
	fi
	# Where prompts read from: the terminal on stdin, else the controlling terminal (the installer is usually
	# started as `curl ... | sudo sh`, so stdin is a pipe), else nowhere (every prompt then needs a flag).
	UI_IN=""
	if [ -t 0 ]; then
		UI_IN=/dev/stdin
	elif { : </dev/tty; } 2>/dev/null; then
		UI_IN=/dev/tty
	fi
	UI_GUM=0
	if [ "$UI_PLAIN" != 1 ] && [ "$UI_TTY_OUT" = 1 ] && [ -n "$UI_IN" ] && command -v gum >/dev/null 2>&1; then
		UI_GUM=1
	fi
	UI_WIDTH=78
	if [ "$UI_TTY_OUT" = 1 ] && [ -n "${COLUMNS:-}" ] && [ "$COLUMNS" -ge 50 ] 2>/dev/null && [ "$COLUMNS" -lt 78 ]; then
		UI_WIDTH="$COLUMNS"
	fi
	if [ "$UI_COLOR" = 1 ]; then
		C_RESET=$'\033[0m' C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_RED=$'\033[31m' C_GREEN=$'\033[32m'
		C_YELLOW=$'\033[33m' C_ACCENT=$'\033[38;5;75m'
	else
		C_RESET="" C_BOLD="" C_DIM="" C_RED="" C_GREEN="" C_YELLOW="" C_ACCENT=""
	fi
	if [ "$UI_UNICODE" = 1 ]; then
		G_OK="✔" G_FAIL="✖" G_WARN="▲" G_ARROW="➜" G_SKIP="·"
		B_TL="╭" B_TR="╮" B_BL="╰" B_BR="╯" B_V="│" G_RULE="─"
		UI_FRAMES="⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"
	else
		G_OK="+" G_FAIL="x" G_WARN="!" G_ARROW=">" G_SKIP="-"
		B_TL="+" B_TR="+" B_BL="+" B_BR="+" B_V="|" G_RULE="-"
		UI_FRAMES="| / - \\"
	fi
	[ -n "$UI_LOG" ] || ui_log_set "$(mktemp "${TMPDIR:-/tmp}/berth-install.XXXXXX")"
}

# ---------------------------------------------------------------------------------------------------------- log

# ui_log_set <file>: log there from now on, carrying over what was logged so far. The file is mode 600.
ui_log_set() {
	local new="$1" old="$UI_LOG"
	mkdir -p "$(dirname "$new")"
	: >>"$new"
	chmod 600 "$new"
	if [ -n "$old" ] && [ -f "$old" ] && [ "$old" != "$new" ]; then
		cat "$old" >>"$new"
		rm -f "$old"
	fi
	UI_LOG="$new"
}

ui_log() { [ -z "$UI_LOG" ] || printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$UI_LOG"; }

# ---------------------------------------------------------------------------------------------------------- text

ui_rule() { # ui_rule <width>: a horizontal line
	local n="$1" out=""
	while [ "$n" -gt 0 ]; do
		out="$out$G_RULE"
		n=$((n - 1))
	done
	printf '%s' "$out"
}

ui_banner() { # ui_banner <title> <tagline>
	printf '\n  %s%s%s%s  %s%s%s\n' "$C_BOLD" "$C_ACCENT" "$1" "$C_RESET" "$C_DIM" "${2:-}" "$C_RESET"
	printf '  %s%s%s\n\n' "$C_DIM" "$(ui_rule $((UI_WIDTH - 4)))" "$C_RESET"
	ui_log "== $1 ${2:-}"
}

ui_section() { # ui_section <title>
	printf '\n%s%s%s %s%s%s\n' "$C_ACCENT" "$G_ARROW" "$C_RESET" "$C_BOLD" "$1" "$C_RESET"
	ui_log "-- $1"
}

ui_info() {
	printf '  %s\n' "$*"
	ui_log "$*"
}
ui_dim() {
	printf '  %s%s%s\n' "$C_DIM" "$*" "$C_RESET"
	ui_log "$*"
}
ui_ok() {
	printf '  %s%s%s %s\n' "$C_GREEN" "$G_OK" "$C_RESET" "$*"
	ui_log "ok: $*"
}
ui_warn() {
	printf '  %s%s%s %s\n' "$C_YELLOW" "$G_WARN" "$C_RESET" "$*" >&2
	ui_log "warning: $*"
}
ui_fail() {
	printf '  %s%s%s %s\n' "$C_RED" "$G_FAIL" "$C_RESET" "$*" >&2
	ui_log "error: $*"
}

# ui_die <message> [hint...]: print the failure, where the log is, and stop.
ui_die() {
	ui_show_cursor
	printf '\n  %s%s %s%s\n' "$C_RED$C_BOLD" "$G_FAIL" "$1" "$C_RESET" >&2
	ui_log "fatal: $1"
	shift
	local line
	for line in "$@"; do printf '    %s\n' "$line" >&2; done
	[ -z "$UI_LOG" ] || printf '    %sLog: %s%s\n\n' "$C_DIM" "$UI_LOG" "$C_RESET" >&2
	exit 1
}

# ui_check <ok|warn|fail|skip> <label> <value> [hint]: one row of the preflight table.
ui_check() {
	local state="$1" label="$2" value="$3" hint="${4:-}" glyph color
	case "$state" in
	ok) glyph="$G_OK" color="$C_GREEN" ;;
	warn) glyph="$G_WARN" color="$C_YELLOW" ;;
	fail) glyph="$G_FAIL" color="$C_RED" ;;
	*) glyph="$G_SKIP" color="$C_DIM" ;;
	esac
	printf '  %s%s%s %-16s %s\n' "$color" "$glyph" "$C_RESET" "$label" "$value"
	if [ -n "$hint" ]; then
		printf '    %s%-16s %s%s\n' "$C_DIM" "" "$hint" "$C_RESET"
	fi
	ui_log "check $state: $label: $value${hint:+ ($hint)}"
}

# ui_box <title> <line>...: a bordered summary. Lines are plain text (they are measured, so no colour codes).
ui_box() {
	local title="$1" line max=0 width pad
	shift
	for line in "$title" "$@"; do
		[ "${#line}" -le "$max" ] || max="${#line}"
	done
	width=$((max + 2))
	[ "$width" -ge 44 ] || width=44
	printf '\n  %s%s%s%s%s\n' "$C_ACCENT" "$B_TL" "$(ui_rule "$width")" "$B_TR" "$C_RESET"
	pad=$((width - 1 - ${#title}))
	[ "$pad" -ge 0 ] || pad=0
	printf '  %s%s%s %s%s%s%*s%s%s%s\n' "$C_ACCENT" "$B_V" "$C_RESET" "$C_BOLD" "$title" "$C_RESET" "$pad" "" "$C_ACCENT" "$B_V" "$C_RESET"
	printf '  %s%s%s%*s%s%s%s\n' "$C_ACCENT" "$B_V" "$C_RESET" "$((width))" "" "$C_ACCENT" "$B_V" "$C_RESET"
	for line in "$@"; do
		pad=$((width - 1 - ${#line}))
		[ "$pad" -ge 0 ] || pad=0
		printf '  %s%s%s %s%*s%s%s%s\n' "$C_ACCENT" "$B_V" "$C_RESET" "$line" "$pad" "" "$C_ACCENT" "$B_V" "$C_RESET"
	done
	printf '  %s%s%s%s%s\n' "$C_ACCENT" "$B_BL" "$(ui_rule "$width")" "$B_BR" "$C_RESET"
	ui_log "box: $title"
	for line in "$@"; do ui_log "  $line"; done
}

# ------------------------------------------------------------------------------------------------------ progress

ui_hide_cursor() { [ "$UI_COLOR" != 1 ] || printf '\033[?25l'; }
ui_show_cursor() { [ "$UI_COLOR" != 1 ] || printf '\033[?25h'; }

ui_sleep() { sleep 0.1 2>/dev/null || sleep 1; }

# ui_run <label> <command> [args...]: run the command with all output going to the log. On a terminal an animated
# spinner shows the label; otherwise one line is printed when it starts. Ends with a check mark or a cross and, on
# failure, the last lines of output. Returns the command's exit status. The command runs in a background subshell, so
# it can be a shell function but cannot set variables for the caller.
ui_run() {
	local label="$1" pid rc=0 start i=0 elapsed
	local -a frames
	shift
	ui_log "run: $*"
	start="$(date +%s)"
	if [ "$UI_COLOR" = 1 ]; then
		"$@" </dev/null >>"$UI_LOG" 2>&1 &
		pid=$!
		UI_SPIN_PID="$pid"
		trap 'kill "$UI_SPIN_PID" 2>/dev/null; ui_show_cursor; printf "\n"; exit 130' INT TERM
		ui_hide_cursor
		read -r -a frames <<<"$UI_FRAMES"
		while kill -0 "$pid" 2>/dev/null; do
			i=$(((i + 1) % ${#frames[@]}))
			printf '\r\033[K  %s%s%s %s' "$C_ACCENT" "${frames[$i]}" "$C_RESET" "$label"
			ui_sleep
		done
		wait "$pid" || rc=$?
		trap - INT TERM
		printf '\r\033[K'
		ui_show_cursor
	else
		printf '  %s %s ...\n' "$G_ARROW" "$label"
		"$@" </dev/null >>"$UI_LOG" 2>&1 || rc=$?
	fi
	elapsed=$(($(date +%s) - start))
	if [ "$rc" = 0 ]; then
		if [ "$elapsed" -ge 3 ]; then
			printf '  %s%s%s %s %s(%ss)%s\n' "$C_GREEN" "$G_OK" "$C_RESET" "$label" "$C_DIM" "$elapsed" "$C_RESET"
		else
			printf '  %s%s%s %s\n' "$C_GREEN" "$G_OK" "$C_RESET" "$label"
		fi
	else
		printf '  %s%s%s %s (exit %s)\n' "$C_RED" "$G_FAIL" "$C_RESET" "$label" "$rc" >&2
		if [ -n "$UI_LOG" ] && [ -s "$UI_LOG" ]; then
			printf '%s' "$C_DIM" >&2
			tail -n 12 "$UI_LOG" | sed 's/^/      /' >&2
			printf '%s' "$C_RESET" >&2
		fi
	fi
	ui_log "done($rc): $label"
	return "$rc"
}

# --------------------------------------------------------------------------------------------------------- prompts

# ui_read <var> <silent 0|1>: one line from the terminal into the variable. Returns 1 when there is no terminal.
ui_read() {
	local __var="$1" __silent="$2" __line=""
	[ -n "$UI_IN" ] || return 1
	if [ "$__silent" = 1 ]; then
		IFS= read -r -s __line <"$UI_IN" || return 1
		printf '\n' >&2
	else
		IFS= read -r __line <"$UI_IN" || return 1
	fi
	printf -v "$__var" '%s' "$__line"
}

# ui_confirm <question> <y|n default>: 0 for yes. With UI_YES=1 (--yes) the answer is the "yes" without asking. With no
# terminal and no --yes the answer is the default, so a missing flag never does something risky by accident.
ui_confirm() {
	local question="$1" default="${2:-n}" reply="" hint
	if [ "$UI_YES" = 1 ]; then
		printf '  %s%s%s %s %s(yes, --yes)%s\n' "$C_GREEN" "$G_OK" "$C_RESET" "$question" "$C_DIM" "$C_RESET"
		ui_log "confirm: $question -> yes (--yes)"
		return 0
	fi
	if [ -z "$UI_IN" ]; then
		ui_log "confirm: $question -> $default (no terminal)"
		[ "$default" = y ]
		return
	fi
	if [ "$UI_GUM" = 1 ]; then
		local gum_default=false
		[ "$default" != y ] || gum_default=true
		if gum confirm --default="$gum_default" "$question" <"$UI_IN"; then
			ui_log "confirm: $question -> yes (gum)"
			return 0
		fi
		ui_log "confirm: $question -> no (gum)"
		return 1
	fi
	hint="[y/N]"
	[ "$default" != y ] || hint="[Y/n]"
	while true; do
		printf '  %s?%s %s %s%s%s ' "$C_ACCENT" "$C_RESET" "$question" "$C_DIM" "$hint" "$C_RESET" >&2
		ui_read reply 0 || return 1
		[ -n "$reply" ] || reply="$default"
		case "$reply" in
		y | Y | yes | YES | Yes)
			ui_log "confirm: $question -> yes"
			return 0
			;;
		n | N | no | NO | No)
			ui_log "confirm: $question -> no"
			return 1
			;;
		esac
		printf '    %sPlease answer y or n.%s\n' "$C_YELLOW" "$C_RESET" >&2
	done
}

# ui_ask <var> <label> <default> <validator> <expected>: ask until the validator function accepts the answer.
# An empty answer takes the default. Without a terminal it fails (the caller names the flag that avoids the question).
ui_ask() {
	local __var="$1" label="$2" default="$3" validator="$4" expected="$5" answer=""
	[ -n "$UI_IN" ] || return 1
	while true; do
		if [ "$UI_GUM" = 1 ]; then
			answer="$(gum input --prompt "$label: " --value "$default" <"$UI_IN")" || return 1
		else
			printf '  %s?%s %s%s%s ' "$C_ACCENT" "$C_RESET" "$label" "${default:+ $C_DIM($default)$C_RESET}" ":" >&2
			ui_read answer 0 || return 1
		fi
		[ -n "$answer" ] || answer="$default"
		if "$validator" "$answer"; then
			printf -v "$__var" '%s' "$answer"
			ui_log "answer: $label -> $answer"
			return 0
		fi
		printf '    %s%s Expected: %s.%s\n' "$C_YELLOW" "$G_WARN" "$expected" "$C_RESET" >&2
	done
}

# ui_secret <var> <label>: hidden input (join tokens, passwords). Never logged.
ui_secret() {
	local __var="$1" label="$2" answer=""
	[ -n "$UI_IN" ] || return 1
	if [ "$UI_GUM" = 1 ]; then
		answer="$(gum input --password --prompt "$label: " <"$UI_IN")" || return 1
	else
		printf '  %s?%s %s %s(input hidden):%s ' "$C_ACCENT" "$C_RESET" "$label" "$C_DIM" "$C_RESET" >&2
		ui_read answer 1 || return 1
	fi
	printf -v "$__var" '%s' "$answer"
}

# ------------------------------------------------------------------------------------------------------ validators

ui_valid_domain() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; }
ui_valid_email() { [[ "$1" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; }
ui_valid_port() { [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$1))" -ge 1 ] && [ "$((10#$1))" -le 65535 ]; }
