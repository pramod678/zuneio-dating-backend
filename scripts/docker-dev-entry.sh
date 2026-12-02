#!/bin/sh
# Development entrypoint for the API and worker containers (infrastructure/docker/docker-compose.app.yml).
# backend/.env points at Postgres and Redis on this computer as "localhost"; inside a container that
# is the container itself, so those hosts are swapped for the computer (host.docker.internal).
set -e
to_host() { printf %s "$1" | sed -e 's#@localhost:#@host.docker.internal:#' -e 's#@127\.0\.0\.1:#@host.docker.internal:#' -e 's#//localhost:#//host.docker.internal:#' -e 's#//127\.0\.0\.1:#//host.docker.internal:#'; }
DATABASE_URL="$(to_host "$DATABASE_URL")"
REDIS_URL="$(to_host "$REDIS_URL")"
export DATABASE_URL REDIS_URL
# Restarts on code changes (polling, as file events don't cross into Docker on macOS).
exec node node_modules/nodemon/bin/nodemon.js --legacy-watch --watch src --ext js,json --delay 0.5 "$@"
