#!/bin/bash
# Every test, or the vitest arguments given, against a throwaway Postgres that is gone with its data when this ends:
#   bin/test-db.sh [src/memory/search.test.ts …]
# --rm removes the container's anonymous volume with it; a container started without it left its data behind each time.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -m1 ':pg17-search$') || { echo "no Postgres image: run docker compose build"; exit 1; }
name="nbrain-test-$$"
trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM
docker run -d --rm --name "$name" --memory 900m -e POSTGRES_PASSWORD=test -e POSTGRES_DB=nbrain_t_gate -p 127.0.0.1::5432 "$image" \
  postgres -c shared_preload_libraries=pg_search -c shared_buffers=128MB >/dev/null
# over TCP: the image's first-run server listens on its socket only, and restarts
for _ in $(seq 120); do docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 0.5; done
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
export TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:$port/nbrain_t_gate" BRAIN_HOME="${TEST_BRAIN_HOME:-$(mktemp -d)}"
unset DATABASE_URL
# three files at a time: more, on a busy Mac, passes the tests' five seconds
npx vitest run --maxWorkers=3 "$@"
