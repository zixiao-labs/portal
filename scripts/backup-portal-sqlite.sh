#!/usr/bin/env bash
# Run on the verified production server via Workbench, as the deployment user.
set -euo pipefail
umask 077

mode=cutover
if [[ $# == 1 && $1 == --online ]]; then
  mode=online
elif [[ $# != 0 ]]; then
  echo 'Usage: bash backup-portal-sqlite.sh [--online]' >&2
  exit 1
fi
name=zixiao-portal
volume=zixiao-portal-data
root=$HOME/.zixiao-portal-backups
exec 9>"$HOME/.zixiao-portal-deploy.lock"
flock --nonblock 9 || { echo 'A portal deployment or backup is already running.' >&2; exit 1; }

[[ $(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$name") == "$volume" ]] ||
  { echo 'Expected the legacy Portal SQLite volume.' >&2; exit 1; }
sqlite=$(docker container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$name" |
  awk '/^SQLITE_PATH=/')
[[ $sqlite == 'SQLITE_PATH=/data/portal.sqlite' ]] ||
  { echo 'Unexpected SQLite path; confirm the database in use before backing up.' >&2; exit 1; }
id=$(docker container inspect --format '{{.Id}}' "$name")
image=$(docker container inspect --format '{{.Image}}' "$name")
state=$(docker container inspect --format '{{.State.Status}}' "$name")
if [[ $mode == online ]]; then
  [[ $state == running ]] || { echo 'Online backup requires a running legacy Portal.' >&2; exit 1; }
  mkdir -p -- "$root/$id"
  # Kept separate so an online snapshot can never pass the cutover gate.
  directory=$(mktemp -d "$root/$id/online-$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
else
  [[ $state == exited ]] ||
    { echo 'Stop the legacy Portal and its writers in an approved maintenance window first.' >&2; exit 1; }
  writers=$(docker ps --filter "volume=$volume" --format '{{.ID}}')
  [[ -z $writers ]] ||
    { echo 'Another running container still mounts the legacy volume.' >&2; exit 1; }
  finished=$(docker container inspect --format '{{.State.FinishedAt}}' "$name")
  directory=$root/$id/$finished
  mkdir -p -- "$directory"
fi
[[ ! -e "$directory/portal.sqlite" ]] ||
  { echo 'A backup already exists for this destination.' >&2; exit 1; }

docker run --rm --pull never --network none --user 0:0 \
  --mount "type=volume,source=$volume,target=/data,readonly" \
  --mount "type=bind,source=$directory,target=/backup" \
  --env "BACKUP_UID=$(id -u)" --env "BACKUP_GID=$(id -g)" --env "BACKUP_MODE=$mode" \
  --entrypoint node "$image" --input-type=module -e '
    import { chmodSync, chownSync, copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
    import { backup, DatabaseSync } from "node:sqlite";
    process.umask(0o077);
    const directory = mkdtempSync("/backup/.incomplete-");
    const temporary = directory + "/portal.sqlite";
    try {
      const online = process.env.BACKUP_MODE === "online";
      let sourcePath = "/data/portal.sqlite";
      if (!online) {
        // With all writers stopped, stage the journal with the database so
        // SQLite can recover without writing back to the production volume.
        const staged = "/tmp/portal-source.sqlite";
        copyFileSync(sourcePath, staged);
        for (const suffix of ["-wal", "-journal"]) {
          try { copyFileSync(sourcePath + suffix, staged + suffix); }
          catch (error) { if (error.code !== "ENOENT") throw error; }
        }
        sourcePath = staged;
      }
      using source = new DatabaseSync(sourcePath, { readOnly: online, timeout: 5000 });
      await backup(source, temporary);
      {
        using snapshot = new DatabaseSync(temporary);
        snapshot.exec("PRAGMA journal_mode=DELETE");
        if (snapshot.prepare("PRAGMA quick_check").all().some((row) => row.quick_check !== "ok"))
          throw new Error("Backup failed quick_check");
        if (snapshot.prepare("PRAGMA foreign_key_check").get())
          throw new Error("Backup contains foreign key violations");
      }
      chmodSync(temporary, 0o600);
      chownSync(temporary, Number(process.env.BACKUP_UID), Number(process.env.BACKUP_GID));
      renameSync(temporary, "/backup/portal.sqlite");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  '
sha256sum -- "$directory/portal.sqlite"
