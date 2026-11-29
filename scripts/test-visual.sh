#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p artifacts

# Use the same rendering environment on CI and on developer machines.
echo 'Preparing the Linux/amd64 visual test image...'
image=$(docker build --quiet --platform linux/amd64 --file tests/visual/Dockerfile \
  --build-arg "TEST_UID=$(id -u)" --build-arg "TEST_GID=$(id -g)" .)
network=$(docker network create "portal-visual-$(date +%s)-$$")
postgres=
cleanup() {
  if [ -n "$postgres" ]; then docker rm -f "$postgres" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
postgres=$(docker run --detach --rm --network "$network" --network-alias postgres \
  --env POSTGRES_USER=portal --env POSTGRES_PASSWORD=portal --env POSTGRES_DB=portal_test postgres:18-alpine)
attempt=0
until docker exec "$postgres" pg_isready -h 127.0.0.1 -U portal -d portal_test >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then echo 'Visual test PostgreSQL did not start.' >&2; exit 1; fi
  sleep 1
done
docker run --rm --init --platform linux/amd64 --shm-size=256m --network "$network" \
  --env CI \
  --env TEST_DATABASE_URL=postgresql://portal:portal@postgres:5432/portal_test \
  --mount "type=bind,source=$PWD/artifacts,target=/app/artifacts" \
  --mount "type=bind,source=$PWD/tests/visual/__snapshots__,target=/app/tests/visual/__snapshots__" \
  "$image" pnpm exec lightning run --project visual "$@"
