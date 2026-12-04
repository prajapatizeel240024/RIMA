#!/usr/bin/env bash
# Bring Rental Desk up on this machine: Postgres, dependencies, the database, the checks, the app.
#
#   ./deploy.sh            build and serve the app at http://localhost:4301 (same as "up")
#   ./deploy.sh dev        serve the app with live reload at http://localhost:4300
#   ./deploy.sh setup      rebuild the database from the seed (drops everything in it)
#   ./deploy.sh check      typecheck, tests and the production build, nothing else
#   ./deploy.sh eval       run the golden set against the real model (needs ANTHROPIC_API_KEY in .env)
#   ./deploy.sh stop       stop the Postgres this script started
#
# Postgres: "docker compose" when Docker is installed, else a local Postgres 16 cluster
# in $RENTAL_DESK_PGDATA (default ~/rental-desk-pgdata), created on first run. The Postgres
# binaries come from $PG_BIN, else Homebrew's postgresql@16, else PATH.
# A Postgres already answering on port 54329 is used as it is.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

export LC_ALL=en_US.UTF-8
# A proxy left in the shell would send the assistant's calls somewhere other than the Anthropic API.
unset ANTHROPIC_BASE_URL

PG_PORT=54329
PG_USER=rental_desk
PG_DB=rental_desk
PGDATA_DIR="${RENTAL_DESK_PGDATA:-$HOME/rental-desk-pgdata}"
MODE="${1:-up}"

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'deploy.sh: %s\n' "$*" >&2; exit 1; }

have_docker() { command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; }

# A directory holding a whole Postgres server: initdb alone (from libpq) cannot create a cluster.
find_pg_bin() {
  local candidate
  for candidate in "${PG_BIN:-}" "$(brew --prefix postgresql@16 2>/dev/null)/bin" "$(brew --prefix postgresql@17 2>/dev/null)/bin" "$(dirname "$(command -v pg_ctl 2>/dev/null || echo /nowhere/pg_ctl)")"; do
    if [ -x "$candidate/pg_ctl" ] && [ -x "$candidate/initdb" ] && [ -x "$candidate/postgres" ]; then
      printf '%s' "$candidate"
      return
    fi
  done
  die "No complete Postgres install found (need pg_ctl, initdb and postgres together). Install Docker Desktop, or: brew install postgresql@16"
}

psql_cmd() { command -v psql >/dev/null 2>&1 && printf psql || printf '%s/psql' "$(find_pg_bin)"; }

pg_up() { "$(psql_cmd)" -h localhost -p "$PG_PORT" -U "$PG_USER" -d postgres -tAc "select 1" >/dev/null 2>&1; }

wait_for_pg() {
  for _ in $(seq 1 30); do
    pg_up && return 0
    sleep 1
  done
  die "Postgres did not answer on port $PG_PORT within 30 seconds."
}

start_postgres() {
  if pg_up; then
    say "Postgres is already answering on port $PG_PORT"
    return
  fi
  if have_docker; then
    say "Starting Postgres with Docker"
    docker compose up -d
    wait_for_pg
    return
  fi
  local bin psql
  bin="$(find_pg_bin)"; psql="$(psql_cmd)"
  if [ ! -f "$PGDATA_DIR/PG_VERSION" ]; then
    say "Creating a Postgres cluster in $PGDATA_DIR with $bin"
    "$bin/initdb" -D "$PGDATA_DIR" -U "$PG_USER" --auth=trust -E UTF8 >/dev/null
  fi
  say "Starting Postgres from $PGDATA_DIR on port $PG_PORT"
  "$bin/pg_ctl" -D "$PGDATA_DIR" -o "-p $PG_PORT -c unix_socket_directories=''" -l "$PGDATA_DIR/server.log" start >/dev/null
  wait_for_pg
  if [ "$("$psql" -h localhost -p "$PG_PORT" -U "$PG_USER" -d postgres -tAc "select 1 from pg_database where datname = '$PG_DB'")" != "1" ]; then
    say "Creating the $PG_DB database"
    "$psql" -h localhost -p "$PG_PORT" -U "$PG_USER" -d postgres -qc "create database $PG_DB"
  fi
}

stop_postgres() {
  if have_docker && [ -n "$(docker compose ps -q db 2>/dev/null)" ]; then
    say "Stopping Postgres (Docker)"
    docker compose stop db
  elif [ -f "$PGDATA_DIR/postmaster.pid" ]; then
    say "Stopping Postgres in $PGDATA_DIR"
    "$(find_pg_bin)/pg_ctl" -D "$PGDATA_DIR" stop -m fast
  else
    say "No Postgres started by this script is running"
  fi
}

install_deps() {
  say "Installing dependencies"
  npm install --no-fund --no-audit
}

# A database with no tables yet is seeded; one that has them only gets what db/schema.sql adds.
prepare_database() {
  local has_tables
  has_tables="$("$(psql_cmd)" -h localhost -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -tAc "select to_regclass('public.shops') is not null")"
  if [ "$has_tables" = "t" ]; then
    say "Bringing the schema up to date"
    npm run --silent migrate
  else
    say "Loading the seed data"
    npm run --silent setup
  fi
}

run_checks() {
  say "Typecheck"; npm run --silent typecheck
  say "Tests"; npm test --silent
  say "Production build"; npm run --silent build
}

warn_about_keys() {
  if [ ! -f .env ] || ! grep -qE '^ANTHROPIC_API_KEY=.+' .env; then
    say "No ANTHROPIC_API_KEY in .env: the app runs, but the Assistant page is off. See .env.example."
  fi
}

case "$MODE" in
  up)
    start_postgres; install_deps; prepare_database; run_checks; warn_about_keys
    say "Serving the built app at http://localhost:4301 (Ctrl+C to stop)"
    npm start
    ;;
  dev)
    start_postgres; install_deps; prepare_database; warn_about_keys
    say "Serving with live reload at http://localhost:4300 (Ctrl+C to stop)"
    npm run dev
    ;;
  setup)
    start_postgres; install_deps
    say "Rebuilding the database from the seed"
    npm run --silent setup
    ;;
  check)
    start_postgres; install_deps; prepare_database; run_checks
    say "All checks passed"
    ;;
  eval)
    start_postgres; install_deps; prepare_database
    grep -qE '^ANTHROPIC_API_KEY=.+' .env 2>/dev/null || die "The eval needs ANTHROPIC_API_KEY in .env."
    say "Running the golden set against the real model"
    npm run --silent eval:assistant -- "${@:2}"
    ;;
  stop)
    stop_postgres
    ;;
  help|-h|--help)
    sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    die "Unknown mode '$MODE'. Try: ./deploy.sh help"
    ;;
esac
