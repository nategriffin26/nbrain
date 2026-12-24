#!/bin/bash
# Backup (every 6 h under launchd): a consistent pg_dumpall, $BRAIN_HOME (minus raw Postgres data) and this
# repo, to RESTIC_REPOSITORY. More paths: BACKUP_PATHS (space-separated); more excludes: $BRAIN_HOME/backup-excludes
# (restic --exclude-file). An append-only REST server means this machine can't delete or change snapshots.
set -euo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export BRAIN_HOME="${BRAIN_HOME:-$HOME/.brain}"
set -a; source "$BRAIN_HOME/env"; set +a
: "${RESTIC_REPOSITORY:?set RESTIC_REPOSITORY in the env file}"
export RESTIC_PASSWORD_FILE="${RESTIC_PASSWORD_FILE:-$BRAIN_HOME/restic-password}"

stage="$BRAIN_HOME/backup-stage"
mkdir -p "$stage"
# Session ingest prunes no archive version while a marker running.<pid> exists here: the dump below records catalog
# heads that restic must still find on disk. Each run has its own marker; the next run clears those of killed runs.
for stale in "$stage"/running.*; do
  [ -e "$stale" ] || continue
  ps -o command= -p "${stale##*.}" 2>/dev/null | grep -q "backup.sh" || rm -f "$stale"
done
marker="$stage/running.$$"
: >"$marker"
trap 'rm -f "$marker"' EXIT
# --rsyncable (GNU gzip from Homebrew, first on PATH; macOS gzip lacks it) keeps unchanged data byte-identical between
# dumps, so restic stores only what changed.
# pg_dumpall lists the databases once, then dumps each, so a database dropped before its turn fails the backup. On a
# cluster where tests create and drop databases, BACKUP_SKIP_DATABASES names those; every other database is dumped.
docker exec "$PG_CONTAINER" pg_dumpall ${BACKUP_SKIP_DATABASES:+--exclude-database="$BACKUP_SKIP_DATABASES"} -U "$(echo "$DATABASE_URL" | sed -E 's#^[a-z]+://([^:]+):.*#\1#')" | gzip --rsyncable >"$stage/postgres.sql.gz.tmp"
mv "$stage/postgres.sql.gz.tmp" "$stage/postgres.sql.gz"

# Repos: everything git doesn't ignore, plus local/.
# ${extra[@]+...}: macOS bash 3.2 calls an empty array unbound under set -u, and the EXIT trap would turn that into exit 0.
read -r -a extra <<<"${BACKUP_PATHS:-}"
ignored="$stage/repo-ignored"
: >"$ignored"
for repo in "$ROOT" ${extra[@]+"${extra[@]}"}; do
  [ -d "$repo/.git" ] || continue
  git -C "$repo" ls-files --others --ignored --exclude-standard --directory | grep -v '^local/' | sed -e "s#^#$repo/#" -e 's#/$##' >>"$ignored" || true
done
excludes=(--exclude "$BRAIN_HOME/postgres" --exclude node_modules --exclude-file "$ignored")
[ -f "$BRAIN_HOME/backup-excludes" ] && excludes+=(--exclude-file "$BRAIN_HOME/backup-excludes")

restic backup --host "${BACKUP_HOST:-$(hostname -s)}" --tag brain "${excludes[@]}" "$BRAIN_HOME" "$ROOT" ${extra[@]+"${extra[@]}"}
date -u +%Y-%m-%dT%H:%M:%SZ >"$stage/last-ok"
