#!/usr/bin/env bash
set -euo pipefail

bundle=${1:?Specify a deployment bundle}
revision=${2:?Specify the Git commit to deploy}
[[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid Git commit.' >&2; exit 1; }
image=zixiao-portal:$revision
name=zixiao-portal
previous=$name-previous
archived=$name-sqlite
origin=https://zixiaolabs.com

exec 9>"$HOME/.zixiao-portal-deploy.lock"
flock --nonblock 9 || { echo 'A portal deployment is already running.' >&2; exit 1; }
docker image load --input "$bundle/portal.tar.gz"
image_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
server_platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
if [[ $image_platform != "$server_platform" ]]; then
  echo "Image platform $image_platform does not match Docker host $server_platform." >&2
  exit 1
fi
if docker container inspect "$previous" >/dev/null 2>&1; then
  echo "An interrupted deployment left $previous; inspect and recover it before retrying." >&2
  exit 1
fi

network_args=()
data_network=$(sed -n 's/^PORTAL_DATA_NETWORK=//p' "$bundle/portal.env")
if [[ -n $data_network ]]; then
  if [[ ! $data_network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$ ]]; then
    echo 'Invalid PORTAL_DATA_NETWORK.' >&2
    exit 1
  fi
  docker network inspect "$data_network" >/dev/null
  network_args=(--network "$data_network")
fi

# Check the target before taking a working portal down. The first cutover
# requires an offline Workbench backup from this exact stopped container.
legacy=false
if docker container inspect "$name" >/dev/null 2>&1; then
  volume=$(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$name")
  sqlite=$(docker container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$name" |
    awk '/^SQLITE_PATH=/')
  if [[ -n $sqlite || $volume == zixiao-portal-data ]]; then
    if [[ $sqlite != 'SQLITE_PATH=/data/portal.sqlite' || $volume != zixiao-portal-data ]]; then
      echo 'Unexpected SQLite path or mount; verify and migrate the real source before deploying.' >&2
      exit 1
    fi
    legacy=true
  fi
fi
if $legacy; then
  if [[ $(docker container inspect --format '{{.State.Status}}' "$name") != exited ]]; then
    echo 'SQLite cutover requires an approved maintenance window and a Workbench backup. Current portal was not changed.' >&2
    exit 1
  fi
  writers=$(docker ps --filter "volume=$volume" --format '{{.ID}}')
  if [[ -n $writers ]]; then
    echo 'Another running container still mounts the legacy volume.' >&2
    exit 1
  fi
  if docker container inspect "$archived" >/dev/null 2>&1; then
    echo "Resolve the existing $archived container before cutting over." >&2
    exit 1
  fi
  id=$(docker container inspect --format '{{.Id}}' "$name")
  finished=$(docker container inspect --format '{{.State.FinishedAt}}' "$name")
  snapshot=$HOME/.zixiao-portal-backups/$id/$finished/portal.sqlite
  if [[ ! -f $snapshot || -L $snapshot ]]; then
    echo 'Verified backup for this stopped instance not found; run backup-portal-sqlite.sh via Workbench.' >&2
    exit 1
  fi
  docker run --rm --pull never "${network_args[@]}" --env-file "$bundle/portal.env" \
    --user "$(id -u):$(id -g)" --mount "type=bind,source=$(dirname "$snapshot"),target=/backup,readonly" \
    "$image" node scripts/db.mjs cutover /backup/portal.sqlite
else
  check=check
  if docker volume inspect zixiao-portal-data >/dev/null 2>&1; then check='check-import'; fi
  docker run --rm --pull never "${network_args[@]}" --env-file "$bundle/portal.env" "$image" node scripts/db.mjs "$check"
fi

probe() {
  local status
  status=$(curl -q --noproxy '*' --silent --output /dev/null --write-out '%{http_code}' \
    --max-time 3 --header "Host: ${origin#https://}" "http://127.0.0.1:3000/$1") &&
    [[ $status == 200 ]]
}
wait_for_portal() {
  local attempt
  for (( attempt=1; attempt<=20; attempt++ )); do
    # The sitemap query also exercises PostgreSQL, even on a Redis hit.
    if probe login && probe sitemap.xml; then return 0; fi
    if [[ $(docker container inspect --format '{{.State.Running}}' "$name") != true ]]; then
      return 1
    fi
    sleep 2
  done
  return 1
}

restore=false
replace=false
# Called by the EXIT trap.
# shellcheck disable=SC2329
rollback() {
  local status=$?
  trap - EXIT HUP INT TERM
  if $replace; then
    docker container rm --force "$name" >/dev/null 2>&1 || true
  fi
  if $restore; then
    if $legacy; then
      docker container rename "$previous" "$name" || true
      echo 'Legacy SQLite container remains stopped; PostgreSQL may already have accepted writes.' >&2
    elif docker container rename "$previous" "$name" &&
      docker container start "$name" >/dev/null && wait_for_portal; then
      echo 'Restored the previous portal container.' >&2
    else
      echo 'The previous portal container did not recover; inspect Docker on the server.' >&2
    fi
  fi
  exit "$status"
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM

if docker container inspect "$name" >/dev/null 2>&1; then
  docker container rename "$name" "$previous"
  restore=true
  if ! $legacy; then docker container stop "$previous" >/dev/null; fi
fi

replace=true
docker run --detach --init --name "$name" --pull never \
  "${network_args[@]}" \
  --env-file "$bundle/portal.env" --env "PORTAL_ORIGIN=$origin" \
  --env PORT=3000 --env BIND_HOST=0.0.0.0 \
  --publish 127.0.0.1:3000:3000 \
  "$image" >/dev/null

if wait_for_portal; then
  docker container update --restart unless-stopped "$name" >/dev/null
  trap - EXIT HUP INT TERM
  if $restore; then
    if $legacy; then
      docker container rename "$previous" "$archived"
    else
      docker container rm "$previous" >/dev/null
    fi
  fi
  echo "Deployed portal commit $revision."
  exit 0
fi
echo 'Portal readiness check failed. Inspect the release and configuration before retrying.' >&2
exit 1
