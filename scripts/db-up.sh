#!/usr/bin/env bash
# Starts the development Postgres (container wcws-postgres on 127.0.0.1).
# On first run it generates a random password and picks the first free port from 54329 upward
# (another local project may already own 54329), writing both into data/.env. Never overwritten.
set -euo pipefail
cd "$(dirname "$0")/.."

env_file="data/.env"
mkdir -p data

port_free() {
	! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

if [ ! -f "$env_file" ]; then
	umask 077
	password="$(openssl rand -hex 24)"
	port=54329
	while ! port_free "$port"; do
		port=$((port + 1))
		if [ "$port" -gt 54399 ]; then
			echo "db-up: no free port in 54329-54399" >&2
			exit 1
		fi
	done
	{
		echo "WCWS_DB_PASSWORD=${password}"
		echo "WCWS_DB_PORT=${port}"
		echo "DATABASE_URL=postgres://wcws:${password}@127.0.0.1:${port}/wcws"
	} >"$env_file"
	chmod 600 "$env_file"
	echo "db-up: generated $env_file (port ${port})"
fi

docker compose --env-file "$env_file" -f deploy/compose.dev.yml up -d --wait postgres
port="$(grep '^WCWS_DB_PORT=' "$env_file" | cut -d= -f2)"
echo "db-up: wcws-postgres ready on 127.0.0.1:${port}"
