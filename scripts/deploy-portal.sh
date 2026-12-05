#!/usr/bin/env bash
set -euo pipefail

bundle=${1:?Specify a deployment bundle}
revision=${2:?Specify the Git commit to deploy}
digest=${3:?Specify the GHCR image digest}
[[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid Git commit.' >&2; exit 1; }
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid GHCR image digest.' >&2; exit 1; }
repository=ghcr.io/zixiao-labs/portal
image=$repository@$digest
name=zixiao-portal
previous=$name-previous
archived=$name-sqlite
origin=https://zixiaolabs.com

log() {
  printf '[portal-deploy] %s\n' "$*"
}

exec 9>"$HOME/.zixiao-portal-deploy.lock"
flock --nonblock 9 || { echo 'A portal deployment is already running.' >&2; exit 1; }
log "Acquired deployment lock for commit $revision."
if docker container inspect "$previous" >/dev/null 2>&1; then
  echo "An interrupted deployment left $previous; inspect and recover it before retrying." >&2
  exit 1
fi

log "Pulling $image from GHCR."
if ! (
  trap 'rm -f -- "$bundle/registry/config.json"' EXIT
  docker --config "$bundle/registry" image pull "$image"
); then
  log 'GHCR pull failed; existing containers were not changed.' >&2
  exit 1
fi
image_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
server_platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
if [[ $image_platform != "$server_platform" ]]; then
  echo "Image platform $image_platform does not match Docker host $server_platform." >&2
  exit 1
fi
image_revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
if [[ $image_revision != "$revision" ]]; then
  echo "Image revision does not match requested commit $revision." >&2
  exit 1
fi
log "Verified image platform ($image_platform) and commit."

runtime_args=(--pull never --env-file "$bundle/portal.env")
data_network=$(sed -n 's/^PORTAL_DATA_NETWORK=//p' "$bundle/portal.env")
if [[ -n $data_network ]]; then
  if [[ ! $data_network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$ ]]; then
    echo 'Invalid PORTAL_DATA_NETWORK.' >&2
    exit 1
  fi
  log "Checking Docker data network $data_network."
  docker network inspect "$data_network" >/dev/null
  runtime_args+=(--network "$data_network")
fi

# Check the target before taking a working portal down. The first cutover
# requires an offline Workbench backup from this exact stopped container.
legacy=false
old_image=
if docker container inspect "$name" >/dev/null 2>&1; then
  old_image=$(docker container inspect --format '{{.Config.Image}}' "$name")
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
  log 'Checking offline SQLite cutover prerequisites.'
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
  log 'Importing the verified SQLite backup into PostgreSQL.'
  docker run --rm "${runtime_args[@]}" \
    --user "$(id -u):$(id -g)" --mount "type=bind,source=$(dirname "$snapshot"),target=/backup,readonly" \
    "$image" node scripts/db.mjs cutover /backup/portal.sqlite
else
  check=check
  if docker volume inspect zixiao-portal-data >/dev/null 2>&1; then check='check-import'; fi
  log "Running database preflight ($check)."
  docker run --rm "${runtime_args[@]}" "$image" node scripts/db.mjs "$check"
fi

probe_status() {
  local status
  if status=$(curl -q --noproxy '*' --silent --output /dev/null --write-out '%{http_code}' \
    --max-time 3 --header "Host: ${origin#https://}" "http://127.0.0.1:3000/$1"); then
    printf '%s' "$status"
  else
    printf 'unreachable'
  fi
}
wait_for_portal() {
  local attempt login sitemap
  for (( attempt=1; attempt<=20; attempt++ )); do
    login=$(probe_status login)
    sitemap=not-checked
    # The sitemap query also exercises PostgreSQL, even on a Redis hit.
    if [[ $login == 200 ]]; then sitemap=$(probe_status sitemap.xml); fi
    log "Readiness $attempt/20: /login=$login; /sitemap.xml=$sitemap."
    if [[ $login == 200 && $sitemap == 200 ]]; then return 0; fi
    if [[ $(docker container inspect --format '{{.State.Running}}' "$name") != true ]]; then
      log "Container $name is not running." >&2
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
    log 'Removing the failed replacement container.' >&2
    docker container rm --force "$name" >/dev/null 2>&1 || true
  fi
  if $restore; then
    log "Restoring $previous to $name." >&2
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
  log "Preserving the existing container as $previous until readiness passes."
  docker container rename "$name" "$previous"
  restore=true
  if ! $legacy; then docker container stop "$previous" >/dev/null; fi
fi

replace=true
log "Starting $name on 127.0.0.1:3000."
docker run --detach --init --name "$name" "${runtime_args[@]}" \
  --env "PORTAL_ORIGIN=$origin" \
  --env PORT=3000 --env BIND_HOST=0.0.0.0 \
  --publish 127.0.0.1:3000:3000 \
  "$image" >/dev/null

if wait_for_portal; then
  log 'Readiness passed; enabling automatic restarts.'
  docker container update --restart unless-stopped "$name" >/dev/null
  trap - EXIT HUP INT TERM
  if $restore; then
    if $legacy; then
      docker container rename "$previous" "$archived"
      log "Kept the stopped SQLite container as $archived."
    else
      docker container rm "$previous" >/dev/null
      log 'Removed the previous container.'
      # Remove only the replaced Portal image reference, never other images or volumes.
      if [[ $old_image != "$image" ]] &&
        { [[ $old_image == "$repository@"* && ${old_image#*@} =~ ^sha256:[0-9a-f]{64}$ ]] ||
          [[ $old_image =~ ^zixiao-portal:[0-9a-f]{40}$ ]]; }; then
        log "Cleaning up the local reference $old_image."
        if ! docker image rm --no-prune "$old_image"; then
          log 'Could not remove the old image reference; deployment succeeded.' >&2
        fi
      fi
    fi
  fi
  log "Deployed portal commit $revision ($digest)."
  exit 0
fi
echo 'Portal readiness check failed. Inspect the release and configuration before retrying.' >&2
exit 1
